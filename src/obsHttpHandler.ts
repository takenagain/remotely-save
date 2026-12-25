import type { HttpHandlerOptions } from "@aws-sdk/types";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { type HttpRequest, HttpResponse } from "@smithy/protocol-http";
import { buildQueryString } from "@smithy/querystring-builder";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { bufferToArrayBuffer } from "./misc";
import { s3ErrorLogLevel } from "./s3ResponseLog";

/**
 * This is close to origin implementation of FetchHttpHandler
 * https://github.com/aws/aws-sdk-js-v3/blob/main/packages/fetch-http-handler/src/fetch-http-handler.ts
 * that is released under Apache 2 License.
 * But this uses Obsidian requestUrl instead. The caller passes that function in,
 * so this file loads outside Obsidian (tests). There is no timeout here: the sync
 * engine sets one for every request and cancels it through the abort signal.
 */
export class ObsHttpHandler extends FetchHttpHandler {
  constructor(
    private readonly requestUrl: (
      request: RequestUrlParam
    ) => PromiseLike<RequestUrlResponse>,
    private readonly reverseProxyNoSignUrl?: string
  ) {
    super();
  }
  async handle(
    request: HttpRequest,
    { abortSignal }: HttpHandlerOptions = {}
  ): Promise<{ response: HttpResponse }> {
    if (abortSignal?.aborted) {
      const abortError = new Error("Request aborted");
      abortError.name = "AbortError";
      return Promise.reject(abortError);
    }

    let path = request.path;
    if (request.query) {
      const queryString = buildQueryString(request.query);
      if (queryString) {
        path += `?${queryString}`;
      }
    }

    const { port, method } = request;
    let url = `${request.protocol}//${request.hostname}${
      port ? `:${port}` : ""
    }${path}`;
    if (
      this.reverseProxyNoSignUrl !== undefined &&
      this.reverseProxyNoSignUrl !== ""
    ) {
      const urlObj = new URL(url);
      urlObj.host = this.reverseProxyNoSignUrl;
      url = urlObj.href;
    }
    const body =
      method === "GET" || method === "HEAD" ? undefined : request.body;

    const transformedHeaders: Record<string, string> = {};
    for (const key of Object.keys(request.headers)) {
      const keyLower = key.toLowerCase();
      if (keyLower === "host" || keyLower === "content-length") {
        continue;
      }
      transformedHeaders[keyLower] = request.headers[key];
    }

    let contentType: string | undefined = undefined;
    if (transformedHeaders["content-type"] !== undefined) {
      contentType = transformedHeaders["content-type"];
    }

    let transformedBody: any = body;
    if (ArrayBuffer.isView(body)) {
      transformedBody = bufferToArrayBuffer(body);
    }

    const param: RequestUrlParam = {
      body: transformedBody,
      headers: transformedHeaders,
      method: method,
      url: url,
      contentType: contentType,
    };

    const raceOfPromises = [
      this.requestUrl({ ...param, throw: false }).then((rsp) => {
        // Obsidian's default (throw: true) drops the S3 error body and throws
        // an error without $metadata, so the SDK never retries 5xx. With
        // throw: false we return error responses like FetchHttpHandler does:
        // the SDK parses the S3 error and retries 500/502/503/504 itself.
        // The body is logged because the SDK error may not keep it (e.g. B2
        // answers some errors with JSON instead of S3 XML).
        if (rsp.status >= 400) {
          const bodyText = new TextDecoder().decode(rsp.arrayBuffer);
          // Expected misses (404 on GET/HEAD, 412 on GET) are not errors.
          const log =
            s3ErrorLogLevel(method, rsp.status) === "debug"
              ? console.debug
              : console.error;
          log(
            `S3 ${method} ${request.path} status ${rsp.status}: ${bodyText.slice(0, 1000)}`
          );
        }
        const headers = rsp.headers;
        const headersLower: Record<string, string> = {};
        for (const key of Object.keys(headers)) {
          headersLower[key.toLowerCase()] = headers[key];
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(rsp.arrayBuffer));
            controller.close();
          },
        });
        return {
          response: new HttpResponse({
            headers: headersLower,
            statusCode: rsp.status,
            body: stream,
          }),
        };
      }),
    ];

    if (abortSignal) {
      raceOfPromises.push(
        new Promise<never>((resolve, reject) => {
          abortSignal.onabort = () => {
            const abortError = new Error("Request aborted");
            abortError.name = "AbortError";
            reject(abortError);
          };
        })
      );
    }
    return Promise.race(raceOfPromises);
  }
}
