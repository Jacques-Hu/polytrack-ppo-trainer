export function isLocalRequest(request, port) {
  const host = request.headers.host;
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return false;
  const origin = `http://${host}`;
  const matchingOrigin =
    !request.headers.origin || request.headers.origin === origin;
  if (matchingOrigin && request.headers["sec-fetch-site"] !== "cross-site")
    return true;
  // Bookmarks and local-file launchers can navigate to the public document.
  // This exception serves no API data, tokens, scripts, or mutation endpoints.
  const pathname = new URL(request.url, origin).pathname;
  return (
    request.method === "GET" &&
    ["/", "/index.html"].includes(pathname) &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    request.headers["sec-fetch-dest"] === "document"
  );
}
