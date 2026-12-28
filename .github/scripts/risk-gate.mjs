export const NON_OVERRIDABLE_CREDENTIAL_RULE_RE = /secret|sensitive-file/i;
export const NON_OVERRIDABLE_CREDENTIAL_CATEGORIES = new Set(['secret', 'secrets']);
export const ALLOWED_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
export const ALLOWED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const RISK_ACCEPTED_LABEL = 'risk-accepted';

const DECISIVE_REVIEW_STATES = new Set([
  'APPROVED',
  'CHANGES_REQUESTED',
  'DISMISSED',
]);

function normalizeLogin(login) {
  return typeof login === 'string' ? login.trim().toLowerCase() : '';
}

function formatMentions(logins) {
  return logins.map((login) => `@${login}`).join(', ');
}

function shortSha(sha) {
  return typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 12) : 'unknown';
}

/**
 * Returns any secret-exposure or sensitive-file risk flags from a VerificationPayload.
 * Secret findings are never eligible for approval or label override.
 */
export function findSecretFindings(payload) {
  if (!payload || !Array.isArray(payload.riskFlags)) {
    return [];
  }
  return payload.riskFlags.filter((flag) => {
    if (!flag || typeof flag !== 'object') {
      return false;
    }
    const category = String(flag.category ?? '').toLowerCase();
    const ruleId = String(flag.ruleId ?? '');
    return (
      NON_OVERRIDABLE_CREDENTIAL_CATEGORIES.has(category) ||
      NON_OVERRIDABLE_CREDENTIAL_RULE_RE.test(ruleId)
    );
  });
}

/**
 * Computes the latest decisive review state per non-bot user in chronological order.
 * COMMENTED and PENDING reviews do not grant approval or revoke an earlier APPROVED review.
 */
export function resolveEffectiveReviews(reviews) {
  if (!Array.isArray(reviews)) {
    return new Map();
  }

  const ordered = [...reviews].sort((a, b) => {
    const timeA = a?.submitted_at ? Date.parse(a.submitted_at) : 0;
    const timeB = b?.submitted_at ? Date.parse(b.submitted_at) : 0;
    if (timeA !== timeB) {
      return timeA - timeB;
    }
    const idA = typeof a?.id === 'number' ? a.id : 0;
    const idB = typeof b?.id === 'number' ? b.id : 0;
    return idA - idB;
  });

  const latestByUser = new Map();
  for (const review of ordered) {
    if (!review || typeof review !== 'object') {
      continue;
    }
    const user = review.user;
    if (!user || user.type === 'Bot') {
      continue;
    }
    const loginKey = normalizeLogin(user.login);
    if (!loginKey) {
      continue;
    }
    const state = String(review.state ?? '').toUpperCase();
    if (!DECISIVE_REVIEW_STATES.has(state)) {
      continue;
    }
    latestByUser.set(loginKey, review);
  }

  return latestByUser;
}

function hasWritePermissionOrAssociation({
  permission,
  roleName,
  authorAssociation,
}) {
  const perm = typeof permission === 'string' ? permission.toLowerCase() : '';
  const role = typeof roleName === 'string' ? roleName.toLowerCase() : '';

  if (perm || role) {
    return ALLOWED_PERMISSIONS.has(perm) || ALLOWED_PERMISSIONS.has(role);
  }

  const assoc = String(authorAssociation ?? '').toUpperCase();
  return ALLOWED_ASSOCIATIONS.has(assoc);
}

/**
 * Checks whether a PR reviewer is authorized to override a risk threshold failure.
 * Rejects bots and PR self-approvals; checks repo permission (write/maintain/admin)
 * when available, falling back to OWNER/MEMBER/COLLABORATOR association.
 */
export function isAuthorizedReviewer({
  login,
  userType,
  authorAssociation,
  permission,
  roleName,
  prAuthorLogin,
}) {
  const reviewerKey = normalizeLogin(login);
  if (!reviewerKey || userType === 'Bot') {
    return false;
  }
  const authorKey = normalizeLogin(prAuthorLogin);
  if (authorKey && reviewerKey === authorKey) {
    return false;
  }
  return hasWritePermissionOrAssociation({
    permission,
    roleName,
    authorAssociation,
  });
}

/**
 * Checks whether the actor who applied the `risk-accepted` label is authorized.
 */
export function isAuthorizedLabelActor({
  login,
  userType,
  authorAssociation,
  permission,
  roleName,
}) {
  const actorKey = normalizeLogin(login);
  if (!actorKey || userType === 'Bot') {
    return false;
  }
  return hasWritePermissionOrAssociation({
    permission,
    roleName,
    authorAssociation,
  });
}

/**
 * Finds the most recent `labeled` event for `risk-accepted` from GitHub issue events.
 */
export function findRiskAcceptedLabelActor(issueEvents) {
  if (!Array.isArray(issueEvents)) {
    return null;
  }

  let latestEvent = null;
  for (const event of issueEvents) {
    if (!event || event.event !== 'labeled') {
      continue;
    }
    const labelName = String(event.label?.name ?? '').toLowerCase();
    if (labelName !== RISK_ACCEPTED_LABEL) {
      continue;
    }
    if (!latestEvent) {
      latestEvent = event;
      continue;
    }
    const prevTime = latestEvent.created_at ? Date.parse(latestEvent.created_at) : 0;
    const currTime = event.created_at ? Date.parse(event.created_at) : 0;
    if (currTime >= prevTime) {
      latestEvent = event;
    }
  }

  if (!latestEvent?.actor?.login) {
    return null;
  }

  return {
    login: latestEvent.actor.login,
    userType: latestEvent.actor.type ?? 'User',
    authorAssociation: latestEvent.actor.author_association ?? '',
  };
}

/**
 * Pure, deterministic evaluator for the Risk Verification CI gate.
 *
 * Invariants:
 * 1. Build & Test failures can NEVER be overridden.
 * 2. verify-cli runtime/config errors (exit code != 0 and != 1) can NEVER be overridden.
 * 3. Secret exposure or sensitive-file findings can NEVER be overridden.
 * 4. Pure risk-threshold failures on PRs can be overridden ONLY by:
 *    (a) An active APPROVED review on the exact current PR head commit SHA from a
 *        non-author maintainer (write/maintain/admin or OWNER/MEMBER/COLLABORATOR), OR
 *    (b) The `risk-accepted` label on a non-fork PR applied by an authorized maintainer.
 *    Active CHANGES_REQUESTED reviews from authorized maintainers block override.
 */
export function evaluateRiskGate(input) {
  const {
    buildAndTestResult,
    verifyExitCode,
    payload = null,
    isPullRequest = false,
    isFork = false,
    headSha = '',
    prAuthorLogin = null,
    prAuthorAssociation = null,
    reviews = [],
    labels = [],
    labelActor = null,
    permissionsByLogin = new Map(),
  } = input ?? {};

  const effectiveHeadSha = headSha || payload?.headSha || '';
  const secretFindings = findSecretFindings(payload);

  // 1. Build & Test failure — NEVER overridable
  if (buildAndTestResult !== 'success' || payload?.ciTestStatus === 'failed') {
    return {
      passed: false,
      overridden: false,
      canOverride: false,
      status: 'fail_build_and_test',
      gateStatusLabel: 'FAIL — Build & Test Failed (Not Overridable)',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: `Build & Test job did not succeed (result: ${buildAndTestResult || 'unknown'}). Broken builds or failing tests can never be overridden.`,
      credentialExposureCount: secretFindings.length,
      staleApprovers: [],
      blockingReviewers: [],
      remediationHint:
        'Fix the failing build, typecheck, or test suite in the "Build & Test" job and push a new commit.',
    };
  }

  // 2. Runtime/config error or missing verification payload — NEVER overridable
  if (!payload || (verifyExitCode !== 0 && verifyExitCode !== 1)) {
    return {
      passed: false,
      overridden: false,
      canOverride: false,
      status: 'fail_runtime',
      gateStatusLabel: 'FAIL — Verification Error (Not Overridable)',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: !payload
        ? `verify-cli did not emit verification-payload.json (exit code: ${verifyExitCode ?? 'unknown'}).`
        : `verify-cli exited with non-policy error code ${verifyExitCode}.`,
      credentialExposureCount: secretFindings.length,
      staleApprovers: [],
      blockingReviewers: [],
      remediationHint:
        'Inspect the Risk Verification workflow logs to resolve the CLI/config/runtime error.',
    };
  }

  // 3. Secret exposure or sensitive-file findings — NEVER overridable
  if (secretFindings.length > 0) {
    const ruleIds = [...new Set(secretFindings.map((f) => f.ruleId))].join(', ');
    return {
      passed: false,
      overridden: false,
      canOverride: false,
      status: 'fail_secrets',
      gateStatusLabel: 'FAIL — Secret Exposure Detected (Not Overridable)',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: `Detected ${secretFindings.length} secret exposure or sensitive-file finding(s) (${ruleIds}). Secret findings can never be overridden by PR approval or labels.`,
      credentialExposureCount: secretFindings.length,
      staleApprovers: [],
      blockingReviewers: [],
      remediationHint:
        'Remove the exposed secret or sensitive file from the diff, rotate any leaked credentials, and push a clean commit.',
    };
  }

  // 4. Clean pass
  if (verifyExitCode === 0) {
    return {
      passed: true,
      overridden: false,
      canOverride: false,
      status: 'pass',
      gateStatusLabel: 'PASS',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: 'Build & Test passed and verify-cli risk policy passed.',
      credentialExposureCount: 0,
      staleApprovers: [],
      blockingReviewers: [],
      remediationHint: null,
    };
  }

  // 5. verifyExitCode === 1 solely due to risk threshold (Build & Test passed, 0 secrets)
  if (!isPullRequest) {
    return {
      passed: false,
      overridden: false,
      canOverride: false,
      status: 'fail_approval_required',
      gateStatusLabel: 'FAIL — Risk Threshold Exceeded',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: `Overall risk (${payload.overallRisk}) exceeded policy threshold outside a pull request context.`,
      credentialExposureCount: 0,
      staleApprovers: [],
      blockingReviewers: [],
      remediationHint:
        'Review the flagged changes in verification-payload.json or submit changes through a reviewed pull request.',
    };
  }

  const effectiveReviews = resolveEffectiveReviews(reviews);
  const currentHeadApprovers = [];
  const staleApprovers = [];
  const blockingReviewers = [];

  for (const [loginKey, review] of effectiveReviews.entries()) {
    const permEntry = permissionsByLogin?.get(loginKey);
    const authorized = isAuthorizedReviewer({
      login: review.user?.login,
      userType: review.user?.type,
      authorAssociation: review.author_association,
      permission: permEntry?.permission,
      roleName: permEntry?.roleName,
      prAuthorLogin,
    });
    if (!authorized) {
      continue;
    }

    const displayLogin = review.user.login;
    const state = String(review.state ?? '').toUpperCase();
    if (state === 'CHANGES_REQUESTED') {
      blockingReviewers.push(displayLogin);
    } else if (state === 'APPROVED') {
      if (effectiveHeadSha && review.commit_id === effectiveHeadSha) {
        currentHeadApprovers.push(displayLogin);
      } else {
        staleApprovers.push(displayLogin);
      }
    }
  }

  const hasRiskAcceptedLabel = Array.isArray(labels)
    ? labels.some(
        (label) =>
          String(typeof label === 'string' ? label : label?.name ?? '').toLowerCase() ===
          RISK_ACCEPTED_LABEL
      )
    : false;

  const remediationLines = [
    `To clear this Risk Verification gate without weakening policy rules, a repository maintainer (write/maintain/admin permission) can either:`,
    `1. Submit an **APPROVED** review covering commit \`${shortSha(effectiveHeadSha)}\`, or`,
    `2. Apply the \`${RISK_ACCEPTED_LABEL}\` label to this pull request (non-fork PRs only).`,
  ];

  // Active CHANGES_REQUESTED from a maintainer blocks override
  if (blockingReviewers.length > 0) {
    return {
      passed: false,
      overridden: false,
      canOverride: true,
      status: 'fail_approval_required',
      gateStatusLabel: 'FAIL — Reviewer Approval Required',
      overrideMethod: null,
      overrideActor: null,
      overrideCommitSha: null,
      reason: `Risk threshold exceeded and active CHANGES_REQUESTED review(s) from ${formatMentions(blockingReviewers)} block approval override.`,
      credentialExposureCount: 0,
      staleApprovers,
      blockingReviewers,
      remediationHint: `Resolve the requested changes from ${formatMentions(blockingReviewers)} and obtain an APPROVED review on the current commit (\`${shortSha(effectiveHeadSha)}\`).`,
    };
  }

  // (a) Active APPROVED review on the current head commit SHA
  if (currentHeadApprovers.length > 0) {
    const mentions = formatMentions(currentHeadApprovers);
    return {
      passed: true,
      overridden: true,
      canOverride: true,
      status: 'overridden',
      gateStatusLabel: `OVERRIDDEN (Approved by ${mentions})`,
      overrideMethod: 'approved_review',
      overrideActor: currentHeadApprovers[0],
      overrideCommitSha: effectiveHeadSha,
      reason: `Risk threshold exceeded (${payload.overallRisk}), overridden by active maintainer approval from ${mentions} on commit ${shortSha(effectiveHeadSha)}.`,
      credentialExposureCount: 0,
      staleApprovers,
      blockingReviewers: [],
      remediationHint: null,
    };
  }

  // (b) `risk-accepted` label on a non-fork PR from an authorized collaborator
  if (hasRiskAcceptedLabel && !isFork) {
    let labelAuthorized = false;
    let actorDisplay = null;

    if (labelActor?.login) {
      const actorPerm = permissionsByLogin?.get(normalizeLogin(labelActor.login));
      labelAuthorized = isAuthorizedLabelActor({
        login: labelActor.login,
        userType: labelActor.userType,
        authorAssociation: labelActor.authorAssociation,
        permission: actorPerm?.permission,
        roleName: actorPerm?.roleName,
      });
      actorDisplay = labelActor.login;
    } else {
      // Fallback when issue events lookup was unavailable: require collaborator PR association
      labelAuthorized = ALLOWED_ASSOCIATIONS.has(
        String(prAuthorAssociation ?? '').toUpperCase()
      );
    }

    if (labelAuthorized) {
      const labelSuffix = actorDisplay ? ` by @${actorDisplay}` : '';
      return {
        passed: true,
        overridden: true,
        canOverride: true,
        status: 'overridden',
        gateStatusLabel: `OVERRIDDEN (Label ${RISK_ACCEPTED_LABEL}${labelSuffix})`,
        overrideMethod: 'risk_accepted_label',
        overrideActor: actorDisplay,
        overrideCommitSha: effectiveHeadSha,
        reason: `Risk threshold exceeded (${payload.overallRisk}), overridden via \`${RISK_ACCEPTED_LABEL}\` label${labelSuffix} on non-fork PR at commit ${shortSha(effectiveHeadSha)}.`,
        credentialExposureCount: 0,
        staleApprovers,
        blockingReviewers: [],
        remediationHint: null,
      };
    }
  }

  // Not overridden — provide specific diagnostic reason
  const detailParts = [
    `Overall risk (${payload.overallRisk}) exceeded policy threshold; Build & Test passed with zero secret findings, so a maintainer approval override is eligible.`,
  ];
  if (staleApprovers.length > 0) {
    detailParts.push(
      `Previous approval(s) from ${formatMentions(staleApprovers)} targeted an older commit and do not cover ${shortSha(effectiveHeadSha)}.`
    );
  }
  if (hasRiskAcceptedLabel && isFork) {
    detailParts.push(
      `The \`${RISK_ACCEPTED_LABEL}\` label cannot override risk checks on fork pull requests; submit an APPROVED review on commit ${shortSha(effectiveHeadSha)} instead.`
    );
  } else if (hasRiskAcceptedLabel && !isFork) {
    detailParts.push(
      `The \`${RISK_ACCEPTED_LABEL}\` label was not applied by a user with write/maintain/admin repository permission.`
    );
  }

  return {
    passed: false,
    overridden: false,
    canOverride: true,
    status: 'fail_approval_required',
    gateStatusLabel: 'FAIL — Reviewer Approval Required',
    overrideMethod: null,
    overrideActor: null,
    overrideCommitSha: null,
    reason: detailParts.join(' '),
    credentialExposureCount: 0,
    staleApprovers,
    blockingReviewers: [],
    remediationHint: remediationLines.join('\n'),
  };
}

async function fetchCollaboratorPermissionSafe({ github, owner, repo, login, core }) {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username: login,
    });
    return {
      permission: data?.permission ?? '',
      roleName: data?.role_name ?? '',
    };
  } catch (err) {
    const status = err?.status;
    if (status === 403 || status === 404) {
      core?.info?.(
        `Collaborator permission lookup returned HTTP ${status} for @${login}; falling back to author_association.`
      );
      return null;
    }
    throw err;
  }
}

/**
 * GitHub Actions orchestrator helper invoked by `actions/github-script`.
 * Queries PR reviews, labels, and collaborator permissions only when a PR risk
 * override is eligible (Build & Test passed, verify-cli exited 1, zero secrets).
 */
export async function evaluateRiskGateFromGitHub({
  github,
  context,
  core,
  buildAndTestResult,
  verifyExitCode,
  payload,
  headSha,
}) {
  const isPullRequest =
    context.eventName === 'pull_request' ||
    context.eventName === 'pull_request_review';
  const pullNumber = context.payload?.pull_request?.number ?? context.issue?.number;

  // Short-circuit without extra API calls when override cannot or need not apply
  const secretFindings = findSecretFindings(payload);
  const canQueryOverride =
    isPullRequest &&
    Boolean(pullNumber) &&
    buildAndTestResult === 'success' &&
    payload?.ciTestStatus !== 'failed' &&
    verifyExitCode === 1 &&
    Boolean(payload) &&
    secretFindings.length === 0;

  if (!canQueryOverride) {
    return evaluateRiskGate({
      buildAndTestResult,
      verifyExitCode,
      payload,
      isPullRequest,
      headSha,
    });
  }

  const { owner, repo } = context.repo;
  const repoFullName = `${owner}/${repo}`.toLowerCase();

  // Fetch live PR state so labels and head metadata are always current
  const { data: pr } = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });

  const headRepoFullName = String(pr.head?.repo?.full_name ?? '').toLowerCase();
  const isFork = !headRepoFullName || headRepoFullName !== repoFullName;
  const effectiveHeadSha = headSha || pr.head?.sha || payload?.headSha || '';

  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  });

  const labels = Array.isArray(pr.labels) ? pr.labels : [];
  const hasRiskAcceptedLabel = labels.some(
    (label) => String(label?.name ?? '').toLowerCase() === RISK_ACCEPTED_LABEL
  );

  let labelActor = null;
  if (hasRiskAcceptedLabel && !isFork) {
    try {
      const issueEvents = await github.paginate(github.rest.issues.listEvents, {
        owner,
        repo,
        issue_number: pullNumber,
        per_page: 100,
      });
      labelActor = findRiskAcceptedLabelActor(issueEvents);
    } catch (err) {
      core?.info?.(
        `Unable to read issue events for ${RISK_ACCEPTED_LABEL} label actor (${err?.status ?? err?.message}); using collaborator fallback.`
      );
    }
  }

  const loginsToCheck = new Set();
  const effectiveReviews = resolveEffectiveReviews(reviews);
  for (const review of effectiveReviews.values()) {
    if (review.user?.login && review.user.type !== 'Bot') {
      loginsToCheck.add(review.user.login);
    }
  }
  if (labelActor?.login && labelActor.userType !== 'Bot') {
    loginsToCheck.add(labelActor.login);
  }

  const permissionsByLogin = new Map();
  for (const login of loginsToCheck) {
    const perm = await fetchCollaboratorPermissionSafe({
      github,
      owner,
      repo,
      login,
      core,
    });
    if (perm) {
      permissionsByLogin.set(normalizeLogin(login), perm);
    }
  }

  return evaluateRiskGate({
    buildAndTestResult,
    verifyExitCode,
    payload,
    isPullRequest: true,
    isFork,
    headSha: effectiveHeadSha,
    prAuthorLogin: pr.user?.login ?? null,
    prAuthorAssociation: pr.author_association ?? null,
    reviews,
    labels,
    labelActor,
    permissionsByLogin,
  });
}
