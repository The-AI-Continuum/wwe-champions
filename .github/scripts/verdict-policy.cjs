'use strict';

// Pure binding-approval policy for pr-verdict.yml: everything decidable from the
// frozen evidence artifact and the triggering workflow run, with no GitHub API calls.
// Live checks (PR state, required checks, coverage, owner approval, published review)
// stay in the workflow until they are extracted the same way (JOS-490).
//
// Keep this file identical to the repository's `.github/scripts` copy.

const crypto = require('crypto');

const REQUESTED_MODEL = 'openrouter/z-ai/glm-5.3-flash';

function evaluateEvidence({ evidence, missing = false, malformed = false, workflowRun, prNumber, headSha, requiredCheckNames }) {
  const blockReasons = [];
  // Valid JSON that is not an object (null, false, 0, a string, an array) would be falsy or inert
  // downstream and skip every live check, so it is as malformed as unparseable text.
  const notAnObject = !missing && !malformed && (typeof evidence !== 'object' || evidence === null || Array.isArray(evidence));
  if (missing) blockReasons.push('External-review evidence artifact is missing.');
  else if (malformed || notAnObject) blockReasons.push('External-review evidence artifact is malformed.');
  if (notAnObject) evidence = undefined;
  if (workflowRun.conclusion !== 'success') {
    blockReasons.push(`External-review workflow conclusion: ${workflowRun.conclusion}.`);
  }
  if (evidence && (evidence.sourceWorkflowRun !== workflowRun.id ||
      evidence.sourceRunAttempt !== workflowRun.run_attempt)) {
    blockReasons.push('External-review evidence does not match the source workflow run attempt.');
  }
  if (evidence && (evidence.pr?.number !== Number(prNumber) || evidence.pr?.headSha !== headSha)) {
    blockReasons.push('Evidence does not match the API-resolved source pull request.');
  }
  let completePass = false;
  let reviewStatus;
  let phase2EvidenceSha256;
  if (evidence) {
    phase2EvidenceSha256 = crypto.createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    const checks = evidence.phase1?.checks;
    const successfulChecks = Array.isArray(checks) && checks.length > 0 &&
      checks.every(check => typeof check?.name === 'string' && check.name.length > 0 &&
        check.name === check.name.trim() && check.status === 'completed' && check.conclusion === 'success') &&
      new Set(checks.map(check => check.name)).size === checks.length;
    const exactCheckNames = successfulChecks && checks.length === requiredCheckNames.length &&
      requiredCheckNames.every(name => checks.some(check => check.name === name));
    // `skipped` is the recorded empty-coverage outcome; the workflow recomputes coverage before accepting it.
    reviewStatus = evidence.externalReview?.status;
    if (!exactCheckNames || evidence.schemaVersion !== 1 || evidence.phase1?.verdict !== 'pass' ||
        (reviewStatus !== 'completed' && reviewStatus !== 'skipped') ||
        evidence.externalReview?.verdict !== 'pass' ||
        evidence.externalReview?.requestedModel !== REQUESTED_MODEL ||
        evidence.verdict !== 'pass') {
      blockReasons.push('External-review evidence does not contain a complete pass.');
    } else {
      completePass = true;
    }
  }
  return { blockReasons, completePass, reviewStatus, phase2EvidenceSha256 };
}

// Reasons decided from the live pulls.get result against the frozen evidence.
function evaluateLivePr({ pr, evidence, workflowRun }) {
  const blockReasons = [];
  // Agents must open PRs as a bot (GitHub App); a personal login is an accidental fallback.
  if (pr.user?.type !== 'Bot') blockReasons.push('PR was opened with a personal login; open a new PR as the bot.');
  if (pr.state !== 'open') blockReasons.push(`Pull request is ${pr.state}.`);
  if (pr.head.sha !== evidence.pr.headSha) blockReasons.push('Pull request head SHA changed after review.');
  if (workflowRun.head_sha !== evidence.pr.headSha) {
    blockReasons.push('Evidence revision does not match the source workflow run.');
  }
  return blockReasons;
}

const COVERAGE_REASON = 'External review recorded empty coverage that this verifier cannot confirm.';
const FILE_LIST_LIMIT = 3000;

// The evidence artifact is PR-controlled input: recompute empty coverage from the API file list
// with the trusted default-branch classifier. `loadCoverage` is injected so a missing helper blocks.
function evaluateCoverage({ evidence, reviewStatus, prFileList, loadCoverage }) {
  if (reviewStatus !== 'skipped') return { blockReasons: [], lockfileSkip: false };
  try {
    if (evidence.externalReview.reason !== 'no-reviewable-files') {
      throw new Error('Unknown empty-coverage reason');
    }
    if (prFileList.length >= FILE_LIST_LIMIT) throw new Error('PR file list is truncated');
    const { classifyPrFiles, isLockfilePath } = loadCoverage();
    const trusted = classifyPrFiles(prFileList);
    const recorded = evidence.externalReview.coverage;
    if (trusted.changed.length === 0 || trusted.reviewable.length !== 0) {
      throw new Error('PR has reviewable files');
    }
    if (!recorded || recorded.prAgentVersion !== trusted.prAgentVersion ||
        JSON.stringify(recorded.changed) !== JSON.stringify(trusted.changed) ||
        JSON.stringify(recorded.reviewable) !== JSON.stringify(trusted.reviewable)) {
      throw new Error('Producer coverage does not match the trusted computation');
    }
    // No reviewer inspects a lockfile, so a skip never substitutes for a human. Check the raw API list
    // too: the classifier omits removed files, and a renamed-away lockfile only shows in previous_filename.
    const lockfileSkip = trusted.filtered.some(entry => isLockfilePath(entry.file)) ||
      prFileList.some(file => [file.filename, file.previous_filename].some(name => name && isLockfilePath(name)));
    return { blockReasons: [], lockfileSkip };
  } catch {
    return { blockReasons: [COVERAGE_REASON], lockfileSkip: false };
  }
}

const touchesGithub = (prFileList) => prFileList.length >= FILE_LIST_LIMIT || prFileList.some(file =>
  [file.filename, file.previous_filename].some(name => name?.startsWith('.github/')));

// Optional per-repo list of files that decide what the required checks run or scan (scanner, lint
// and test config). A PR that edits one changes the verifier, so it needs the owner like .github/.
const touchesGateControl = (prFileList, gateControlFiles = []) => gateControlFiles.length > 0 &&
  prFileList.some(file => [file.filename, file.previous_filename].some(name => name && gateControlFiles.includes(name)));

// A PR that changes .github/ ran its own workflows and review scripts, so its review evidence
// cannot vouch for itself; lockfile-only PRs are never inspected by a reviewer.
function needsOwnerApproval({ prFileList, lockfileSkip, gateControlFiles }) {
  return lockfileSkip || touchesGithub(prFileList) || touchesGateControl(prFileList, gateControlFiles);
}

function evaluateOwnerApproval({ prFileList, lockfileSkip, reviews, ownerLogin, headSha, gateControlFiles }) {
  if (!needsOwnerApproval({ prFileList, lockfileSkip, gateControlFiles })) return [];
  const ownerReview = reviews.filter(review => review.user?.login === ownerLogin &&
    review.state !== 'COMMENTED').pop();
  // An approval only counts from a human account: a bot or org login cannot stand in for the owner.
  if (ownerReview?.state === 'APPROVED' && ownerReview.user?.type === 'User' &&
      ownerReview.commit_id === headSha) return [];
  return [touchesGateControl(prFileList, gateControlFiles) && !touchesGithub(prFileList)
    ? `This PR changes a scanner/lint/test config that decides what the required checks run (${gateControlFiles.join(', ')}): ${ownerLogin} must approve the current head, then re-run Independent Review.`
    : touchesGithub(prFileList)
    ? `This PR changes .github/ (workflows or review scripts): ${ownerLogin} must approve the current head, then re-run Independent Review.`
    : `This PR changes only dependency lockfiles, which no reviewer inspects: ${ownerLogin} must approve the current head, then re-run Independent Review.`];
}

// The artifact is PR-controlled input: recompute each required check from the live check runs,
// using the most recently completed run of that name.
function evaluateLiveChecks({ liveChecks, requiredCheckNames, appId }) {
  const blockReasons = [];
  // With an appId, only that app's runs count and the newest run id supersedes older ones
  // (a queued rerun must beat an earlier pass); without it, the newest completion decides.
  const stamp = check => String(check.completed_at || check.started_at || '');
  const newestFirst = appId === undefined
    ? (a, b) => stamp(b).localeCompare(stamp(a))
    : (a, b) => Number(b.id) - Number(a.id);
  const source = appId === undefined ? '' : ' from GitHub Actions';
  for (const name of requiredCheckNames) {
    const check = liveChecks
      .filter(candidate => candidate.name === name && (appId === undefined || candidate.app?.id === appId))
      .sort(newestFirst)[0];
    if (!check || check.status !== 'completed' || check.conclusion !== 'success') {
      blockReasons.push(`${name}: live required check${source} is not completed/successful.`);
    }
  }
  return blockReasons;
}

// The published review comment must be the one the evidence names, written by the Actions bot during
// this run, unedited since the evidence hashed it.
function evaluatePublishedReview({ comments, evidence, workflowRun }) {
  const comment = comments.find(candidate => candidate.id === evidence.externalReview.commentId);
  const startedAt = Date.parse(workflowRun.run_started_at || workflowRun.created_at);
  const valid = comment && comment.user?.login === 'github-actions[bot]' &&
    Number.isFinite(startedAt) && Date.parse(comment.created_at) >= startedAt &&
    /PR Reviewer Guide/i.test(comment.body || '') &&
    crypto.createHash('sha256').update(comment.body || '').digest('hex') === evidence.externalReview.contentSha256;
  return valid ? [] : ['Published external-review evidence is missing, changed, stale, or from an unexpected actor.'];
}

module.exports = {
  evaluateEvidence, evaluateLivePr, evaluateCoverage, needsOwnerApproval, evaluateOwnerApproval,
  evaluateLiveChecks, evaluatePublishedReview, REQUESTED_MODEL,
};
