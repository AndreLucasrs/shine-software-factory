// stdout of `orca orchestration <cmd> --json` on Orca 1.4.326, with synthetic ids and text.
// captured: printed by the real CLI (read-only commands on a finished Run).
// view: the CLI's concise --json view for that command in 1.4.326 (the fields it prints), with the
//       id formats seen in real job.json files (run_, task_, gate_, ctx_ for a Dispatch).
// The adapter contract test (test/orca-contract.test.js) feeds these to src/orca-adapter.js, and
// checks that the fake orca answers with the same fields.
const RUN = 'run_0a1b2c3d4e5f'
const TASK = 'task_1a2b3c4d5e6f'
const TASK2 = 'task_2b3c4d5e6f7a'
const GATE = 'gate_3c4d5e6f7a8b'
const DISPATCH = 'ctx_4d5e6f7a8b9c'

export const IDS = { RUN, TASK, TASK2, GATE, DISPATCH }

const line = (result) => JSON.stringify({ ok: true, result })

export const SAMPLES = {
  // view: runFields(run) + next
  'run-create': line({ runId: RUN, objective: 'factory feature demo: Add a helper', next: 'Create Tasks with orca orchestration task-create --run ' + RUN }),
  // view: TASK_RECEIPT_VIEW
  'task-create': line({ taskId: TASK, status: 'ready' }),
  // view: WORKER_START_VIEW (a ready start)
  'worker-start': line({ dispatchId: DISPATCH, taskId: TASK, runId: RUN, state: 'ready', agent: 'codex' }),
  // view: gateReceipt(gate)
  'gate-create': line({ gateId: GATE, taskId: TASK2, status: 'pending' }),
  'gate-resolve': line({ gateId: GATE, taskId: TASK2, status: 'resolved' }),
  // captured: concise view, no resolution
  'gate-list': line({ gates: [{ id: GATE, taskId: TASK2, status: 'resolved', question: 'Gate and reviews passed. Approve?', options: '["approve","reject","another-round"]' }], runId: RUN }),
  // captured: --full prints the whole response, indented over many lines
  'gate-list --full': JSON.stringify({
    id: '00000000-0000-4000-8000-000000000000',
    ok: true,
    result: {
      runId: RUN,
      gates: [{
        id: GATE,
        run_id: RUN,
        task_id: TASK2,
        question: 'Gate and reviews passed. Approve?',
        options: '["approve","reject","another-round"]',
        status: 'resolved',
        resolution: 'approve, go ahead',
        created_at: '2026-12-01 10:00:00',
        resolved_at: '2026-12-01 10:05:00',
      }],
      count: 1,
    },
    _meta: { runtimeId: '00000000-0000-4000-8000-000000000001' },
  }, null, 2),
  // captured: concise view
  'task-list': line({ tasks: [{ id: TASK, status: 'completed', title: 'Intake' }, { id: TASK2, status: 'ready', title: 'Spec', deps: `["${TASK}"]` }], runId: RUN }),
}
