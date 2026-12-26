// Every queue edit around a natural fade, heard on two real AirPlay sessions.
import {
  type Edit,
  editContinuity,
  EDITS,
  MOMENTS,
} from './helpers/edit-continuity.ts';
import {
  CONNECTION_STRATEGIES,
  type ConnectionStrategy,
} from '../src/connection-strategy.ts';

const strategies = Object.keys(CONNECTION_STRATEGIES) as ConnectionStrategy[];
type Case = Parameters<typeof editContinuity>[0];
const cases: Case[] = [
  {
    edit: 'append while repeating all',
    moment: 'during',
    strategy: 'melofon',
  },
  {
    edit: 'append while repeating all',
    moment: 'during',
    strategy: 'owntone',
  },
  // Each other edit once, rotating the moment and the connection strategy.
  ...EDITS.filter((edit: Edit) => edit !== 'append while repeating all').map((
    edit,
    i,
  ) => ({
    edit,
    moment: MOMENTS[i % MOMENTS.length],
    strategy: strategies[Math.floor(i / MOMENTS.length) % strategies.length],
  })),
];
for (const { edit, moment, strategy } of cases) {
  Deno.test({
    name: `queue edit keeps sound: ${edit} ${moment} a fade (${strategy})`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () => editContinuity({ edit, moment, strategy }),
  });
}
