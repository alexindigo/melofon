export default function heldResponse(
  request: Request & { _raw?: Request },
  context: {
    app: { response(request: Request): Response | Promise<Response> };
  },
) {
  return context.app.response(request._raw ?? request);
}
