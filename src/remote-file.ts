import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip } from "node:zlib";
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
  const { timeoutMs = DOWNLOAD_TIMEOUT_MS } = options;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  // The time limit settles the result itself, before it closes the connection. Closing alone is not enough: a body
  // without a declared length then looks finished, and some responses (such as an upgrade) end without any event.
  const timeLimit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new InputRejectedError(`The download took longer than ${Math.ceil(timeoutMs / 1000)} seconds. ${PASS_A_FILE}`));
      abort.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFollowingRedirects(input, abort.signal, options), timeLimit]);
  } catch (error) {
    if (error instanceof InputRejectedError) throw error;
    const reason = (error as NodeJS.ErrnoException).code ?? "network error";
    throw new InputRejectedError(`Could not download the URL (${reason}). Check the address. ${PASS_A_FILE}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFollowingRedirects(input: string, signal: AbortSignal, options: DownloadOptions) {
  let url = parsePublicUrl(input);
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, signal, options);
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
      throw unexpectedStatus(status);
    }
    return await readBody(response, options.maxBytes ?? MAX_DOCUMENT_BYTES);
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
        // If the connection breaks during a body without a declared length, Node reports it only here.
        outgoing.on("error", (error) => response.destroy(error));
        onResponse(response);
      }
    );
    outgoing.on("error", reject);
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      reject(unexpectedStatus(response.statusCode ?? 101));
    });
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

// The request asks for an uncompressed body, but some servers compress anyway.
function decoded(response: IncomingMessage): Readable {
  const encoding = (response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding === "identity" || encoding === "") return response;
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "br"
        ? createBrotliDecompress()
        : null;
  if (!decoder) {
    response.destroy();
    throw new InputRejectedError(`The URL uses an unsupported content encoding. ${PASS_A_FILE}`);
  }
  return pipeline(response, decoder, () => {}); // errors reach the reader through the decoder
}

function unexpectedStatus(status: number) {
  return new InputRejectedError(`Could not fetch the URL: it returned HTTP ${status}.`);
}

function notPublic() {
  return new InputRejectedError(`The URL does not lead to a public internet address, so it was not fetched. ${PASS_A_FILE}`);
}
