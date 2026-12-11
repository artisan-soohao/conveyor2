'use strict';
/*
 * The STOP file (<project repo>/<limits.stop_file>, default .conveyor/STOP):
 * while it exists, runs in that project stop. Enforced in code, not left to the
 * run skill:
 *   - journal.js refuses to enter a stage (set stage) and records the stop as the
 *     run's outcome; checkpoints of finished work are still recorded, so a resume
 *     continues from them;
 *   - the guard hooks deny pushes, PR/MR creation, Jira writes and new agents;
 *   - the launcher ends the run (after a short grace period) with outcome
 *     interrupted / reason stopped, keeps its slot, and conveyor_start /
 *     conveyor_resume refuse to start one until the file is gone.
 */
const fs = require('fs');
const path = require('path');

function stopFile(cfg) {
  if (!cfg || !cfg.project || !cfg.project.repo) return null;
  const rel = (cfg.limits && cfg.limits.stop_file) || '.conveyor/STOP';
  return path.resolve(cfg.project.repo, rel);
}

/* { path, since } if the STOP file applies to this config, else null. */
function stopped(cfg) {
  const p = stopFile(cfg);
  if (!p) return null;
  try { return { path: p, since: fs.statSync(p).mtime.toISOString() }; } catch { return null; }
}

/* The outcome a stopped run records. Interrupted, so it keeps its slot and can be resumed once STOP is gone. */
function outcome(s, { runId = null, stage = null, note = null } = {}) {
  return {
    status: 'interrupted', reason: 'stopped', stop_file: s.path, pr_url: null,
    summary: `stopped by the STOP file (${s.path})${stage ? ` before ${stage}` : ''}${note ? `; ${note}` : ''}. ` +
      `Delete it, then conveyor_resume${runId ? ` ${runId}` : ''} continues from the last completed stage.`,
  };
}

module.exports = { stopFile, stopped, outcome };
