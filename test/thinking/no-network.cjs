/** Preload with NODE_OPTIONS=--require=...: deny all real sockets in this test process. */
const net = require('node:net');
net.Socket.prototype.connect = function () { throw new Error('QA_NETWORK_DENIED: external sockets forbidden in unit/contract tests'); };
