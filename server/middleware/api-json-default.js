/**
 * Default every /api response to JSON so an accidental res.send(string) never
 * reaches a client that parses JSON as text/html.
 *
 * File responses are the exception: res.download() / res.sendFile() do not
 * override a Content-Type that is already set, so a pre-set JSON type made PDFs
 * and uploads reach the client labelled application/json. Those two helpers
 * therefore clear the default first and let `send` derive the type from the
 * file extension.
 */
function apiJsonDefault(req, res, next) {
  res.setHeader('Content-Type', 'application/json');

  for (const method of ['download', 'sendFile']) {
    const original = res[method];
    if (typeof original !== 'function') continue;
    res[method] = function fileResponse(...args) {
      res.removeHeader('Content-Type');
      return original.apply(this, args);
    };
  }

  next();
}

module.exports = apiJsonDefault;
