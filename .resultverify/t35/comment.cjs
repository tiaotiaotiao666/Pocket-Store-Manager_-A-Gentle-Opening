'use strict';
const fs = require('fs');
const contract = JSON.parse(fs.readFileSync('contracts/frontend-reconstruct.v1.json', 'utf8'));
console.log('$comment 现值:', JSON.stringify(contract.$comment, null, 1));
console.log('顶层键顺序:', Object.keys(contract).join(', '));
