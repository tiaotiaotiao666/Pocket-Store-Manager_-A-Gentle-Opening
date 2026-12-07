'use strict';
// 诊断：读 team.json 里 t28 的验收/verify 契约，确认哪些 verify 命令必须出现在 commandsRun。
const fs = require('fs');
const team = JSON.parse(fs.readFileSync('.agent-teams/frontend-code-edit/team.json', 'utf8'));
const tasks = team.tasks || team.board || [];
const list = Array.isArray(tasks) ? tasks : Object.values(tasks);
const target = list.find((task) => task && (task.id === 't28' || task.taskId === 't28'));
if (!target) {
  console.log('t28 not found; keys:', Object.keys(team));
  console.log('task ids:', list.map((t) => t && (t.id || t.taskId)).join(','));
} else {
  console.log('status:', target.status, 'kind:', target.kind);
  console.log('acceptance:', JSON.stringify(target.acceptance || target.acceptanceCriteria, null, 2));
  console.log('verify:', JSON.stringify(target.verify || target.verifyCommands || target.commands, null, 2));
  console.log('all keys:', Object.keys(target).join(','));
}
