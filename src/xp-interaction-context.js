import { AsyncLocalStorage } from 'node:async_hooks';
import { XpError } from './xp-errors.js';

const execution = new AsyncLocalStorage();

export function runXpInteraction(context, action) {
  return execution.run(context, action);
}

export function withoutXpInteraction(action) {
  return execution.run(undefined, action);
}

export function beginXpInteractionTransaction(database) {
  const context = execution.getStore();
  if (!context || context.database !== database) return null;
  const row = database
    .prepare('SELECT state, deadline FROM xp_interaction_requests WHERE id = ?')
    .get(context.id);
  if (
    !row ||
    row.state === 'cancelled' ||
    (row.state === 'running' && context.clock() >= row.deadline)
  )
    throw new XpError('INTERACTION_CANCELLED');
  if (!['running', 'applied'].includes(row.state))
    throw new XpError('TRANSACTION_CONFLICT');
  return {
    context,
    row,
    changes: database.prepare('SELECT total_changes() AS n').get().n,
  };
}

export function finishXpInteractionTransaction(database, fence) {
  if (!fence) return;
  const { context, row, changes } = fence;
  if (row.state === 'running' && context.clock() >= row.deadline)
    throw new XpError('INTERACTION_CANCELLED');
  if (
    row.state === 'running' &&
    database.prepare('SELECT total_changes() AS n').get().n > changes
  )
    database
      .prepare(
        "UPDATE xp_interaction_requests SET state = 'applied' WHERE id = ? AND state = 'running'",
      )
      .run(context.id);
}
