import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { InputRejectedError, MAX_DOCUMENT_BYTES, tooLargeMessage } from "./document-rules.js";
import { isLocalHostname, isPublicAddress } from "./public-address.js";

const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000; // DNS, every redirect and the body together

const PASS_A_FILE = "If the user trusts this document, they can download the file and pass `path` instead.";

type Resolver = (
  hostname: string,
  options: { all: true; family?: number; hints?: number },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void;

export type DownloadOptions = {
  maxBytes?: number;
  timeoutMs?: number;
  /** Replaced in tests, so they need no network. */
  resolve?: Resolver;
  request?: (url: URL, options: RequestOptions, onResponse: (response: IncomingMessage) => void) => ClientRequest;
};

/** Parses a document URL and refuses everything that is not a plain https URL of a public host. */
export function parsePublicUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new InputRejectedError("`url` is not a valid URL. Pass a public https:// document URL.");
  }
  if (url.protocol !== "https:") {
    throw new InputRejectedError(`Only https:// URLs can be fetched. ${PASS_A_FILE}`);
  }
  if (url.username || url.password) {
    throw new InputRejectedError(`URLs that contain a user name or password are not fetched. ${PASS_A_FILE}`);
  }
  // The URL parser has already turned unusual IPv4 spellings (decimal, octal, hex, short) into dotted form.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isIpLiteral = host.includes(":") || /^[\d.]+$/.test(host);
  if (isIpLiteral ? !isPublicAddress(host) : isLocalHostname(host)) throw notPublic();
  return url;
}

/**
 * A DNS lookup for the socket itself: the addresses checked here are the ones the connection uses, so a name cannot
 * resolve to a public address for the check and to a private one for the connection.
 */
export function publicOnlyLookup(resolve: Resolver = dnsLookup as Resolver): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, family: options.family as number | undefined, hints: options.hints }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
        return callback(notPublic(), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** Downloads a document from a public https URL. Every redirect target passes the same checks as the first URL. */
export async function downloadDocument(input: string, options: DownloadOptions = {}): Promise<Uint8Array> {
  const { maxBytes = MAX_DOCUMENT_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = options;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    let url = parsePublicUrl(input);
    for (let redirects = 0; ; redirects++) {
      const response = await get(url, abort.signal, options);
      const status = response.statusCode ?? 0;

      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.destroy();
        if (redirects === MAX_REDIRECTS) {
          throw new InputRejectedError(`The URL redirects more than ${MAX_REDIRECTS} times. Pass the final document URL.`);
        }
        url = parsePublicUrl(response.headers.location, url);
        continue;
      }
      if (status < 200 || status > 299) {
        response.destroy();
        throw new InputRejectedError(`Could not fetch the URL: it returned HTTP ${status}.`);
      }
      return await readBody(response, maxBytes);
    }
  } catch (error) {
    if (abort.signal.aborted) {
      throw new InputRejectedError(`The download took longer than ${Math.ceil(timeoutMs / 1000)} seconds. ${PASS_A_FILE}`);
    }
    if (error instanceof InputRejectedError) throw error;
    const reason = (error as NodeJS.ErrnoException).code ?? "network error";
    throw new InputRejectedError(`Could not download the URL (${reason}). Check the address. ${PASS_A_FILE}`);
  } finally {
    clearTimeout(timer);
  }
}

function get(url: URL, signal: AbortSignal, { resolve, request = httpsRequest }: DownloadOptions) {
  return new Promise<IncomingMessage>((onResponse, reject) => {
    const outgoing = request(
      url,
      {
        // An agent of its own: the global one can be set up to use a proxy, which would skip the lookup below.
        agent: new Agent({ keepAlive: false }),
        lookup: publicOnlyLookup(resolve),
        signal,
        headers: { accept: "*/*", "accept-encoding": "identity", "user-agent": "packforai-mcp" }
      },
      (response) => {
        response.on("error", () => {}); // a response that is dropped must not crash the process
        onResponse(response);
      }
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

// Counts the bytes as they arrive (after decompression), because Content-Length can be missing or wrong.
async function readBody(response: IncomingMessage, maxBytes: number) {
  if (Number(response.headers["content-length"]) > maxBytes) {
    response.destroy();
    throw new InputRejectedError(tooLargeMessage(maxBytes));
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of decoded(response)) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) throw new InputRejectedError(tooLargeMessage(maxBytes)); // leaving the loop closes the stream
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

// Some servers compress even when asked not to.
function decoded(response: IncomingMessage): Readable {
  const encoding = (response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding === "identity" || encoding === "") return response;
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "br"
        ? createBrotliDecompress()
        : encoding === "deflate"
          ? createInflate()
          : null;
  if (!decoder) {
    response.destroy();
    throw new InputRejectedError(`The URL uses an unsupported content encoding. ${PASS_A_FILE}`);
  }
  return pipeline(response, decoder, () => {}); // errors reach the reader through the decoder
}

function notPublic() {
  return new InputRejectedError(`The URL does not lead to a public internet address, so it was not fetched. ${PASS_A_FILE}`);
}
