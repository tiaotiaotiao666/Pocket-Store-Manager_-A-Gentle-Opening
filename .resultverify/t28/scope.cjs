'use strict';
const fs = require('fs');
const team = JSON.parse(fs.readFileSync('.agent-teams/frontend-code-edit/team.json', 'utf8'));
const list = Array.isArray(team.tasks) ? team.tasks : Object.values(team.tasks || {});
const target = list.find((task) => task && task.id === 't28');
console.log('inScope:', JSON.stringify(target.inScope, null, 2));
console.log('outOfScope:', JSON.stringify(target.outOfScope, null, 2));
