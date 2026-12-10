#!/usr/bin/env node
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const targetScript = path.resolve(__dirname, '../.shiftstone/scripts/plan.js');
import(pathToFileURL(targetScript).href);
