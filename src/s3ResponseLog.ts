/**
 * Console level for an S3 error response logged by the HTTP handler (fsS3.ts).
 *
 * Some error responses are part of normal operation and must not show up as console errors:
 * a 404 on GET or HEAD (the encryption marker of a remote that has none yet, and the absence
 * checks before uploads and deletions) and a 412 on GET (a download whose object changed since
 * the listing; the engine reports that key itself). Everything else is an error.
 */
export const s3ErrorLogLevel = (
  method: string,
  status: number
): "debug" | "error" => {
  const m = method.toUpperCase();
  if (status === 404 && (m === "GET" || m === "HEAD")) {
    return "debug";
  }
  if (status === 412 && m === "GET") {
    return "debug";
  }
  return "error";
};
