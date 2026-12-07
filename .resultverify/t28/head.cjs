'use strict';
const fs = require('fs');
const text = fs.readFileSync('desktop/frontend-reconstruct/materialize.cjs', 'utf8');
const start = text.indexOf("const fs = require(");
console.log(text.slice(start, start + 900));
