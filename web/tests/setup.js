globalThis.window = {
  location: { protocol: 'http:', hostname: 'localhost', hash: '' },
  addEventListener: () => {},
  removeEventListener: () => {}
};
globalThis.document = {
  getElementById: () => null,
  querySelector: () => null,
  body: { classList: { contains: () => false }, appendChild: () => {} }
};

require('../state.js');
require('../utils.js');

module.exports = globalThis.window.WatchParty;
