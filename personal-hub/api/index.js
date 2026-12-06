'use strict';

const { createApp } = require('../server');

let appPromise = null;

module.exports = async function handler(req, res) {
  if (!appPromise) appPromise = createApp();
  const app = await appPromise;
  return app(req, res);
};
