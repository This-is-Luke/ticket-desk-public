/** Release desk: the cards CI posts to Slack, and the command the Promote button runs. */

const SHA = /^[0-9a-f]{40}$/
const THREAD_TS = /^[0-9]{1,12}\.[0-9]{1,9}$/

export function isValidSha(sha) {
  return typeof sha === 'string' && SHA.test(sha)
}

function escapeSlack(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const short = (sha) => String(sha ?? '').slice(0, 7)

function links({ siteUrl, runUrl }) {
  return {
    type: 'context',
    elements: [{ type: 'mrkdwn', text: `<${siteUrl}|Open the site>  ·  <${runUrl}|Deploy log>` }],
  }
}

function confirmButton({ actionId, sha, label, style, title, text, confirm }) {
  return {
    type: 'actions',
    elements: [
      {
        type: 'button',
        ...(style ? { style } : {}),
        action_id: actionId,
        value: sha,
        text: { type: 'plain_text', text: label },
        confirm: {
          title: { type: 'plain_text', text: title },
          text: { type: 'plain_text', text },
          confirm: { type: 'plain_text', text: confirm },
          deny: { type: 'plain_text', text: 'Cancel' },
        },
      },
    ],
  }
}

export function buildDevDeployedCard({ sha, subject, runUrl, siteUrl }) {
  const summary = escapeSlack(String(subject ?? '').split('\n')[0].slice(0, 200))
  return {
    text: `Dev is now running ${short(sha)}: ${summary}`,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `:large_blue_circle: *Dev deployed* · \`${short(sha)}\`\n${summary}` },
      },
      links({ siteUrl, runUrl }),
      confirmButton({
        actionId: 'deploy_promote',
        sha,
        label: 'Promote to prod',
        style: 'primary',
        title: 'Deploy to prod?',
        text: `This puts ${short(sha)} live on windowshop.co.za.`,
        confirm: 'Deploy to prod',
      }),
    ],
    metadata: { event_type: 'windowshop_release', event_payload: { stage: 'dev', sha } },
  }
}

export function buildProdDeployedCard({ sha, previousSha, runUrl, siteUrl }) {
  const blocks = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `:white_check_mark: *Prod deployed* · \`${short(sha)}\` is live.` },
    },
    links({ siteUrl, runUrl }),
  ]
  if (isValidSha(previousSha) && previousSha !== sha) {
    blocks.push(
      confirmButton({
        actionId: 'deploy_rollback',
        sha: previousSha,
        label: `Roll back to ${short(previousSha)}`,
        title: 'Roll prod back?',
        text: `This redeploys ${short(previousSha)}, the version prod was on before.`,
        confirm: 'Roll back',
      })
    )
  }
  return {
    text: `Prod is now running ${short(sha)}`,
    blocks,
    metadata: { event_type: 'windowshop_release', event_payload: { stage: 'prod', sha } },
  }
}

export function buildFailureCard({ stage, sha, runUrl }) {
  const text = `The ${stage} deploy of ${short(sha)} failed. Nothing further was changed by this run.`
  return {
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `:x: *${escapeSlack(text)}*` } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `<${runUrl}|Deploy log>` }] },
    ],
  }
}

/** The one way a prod deploy is started from this PC: GitHub runs it, pinned to a commit. */
export function buildPromoteCommand({ sha, rollback, threadTs }) {
  if (!isValidSha(sha)) throw new Error('ticket-desk: a full commit id is required to deploy')
  if (!THREAD_TS.test(String(threadTs ?? ''))) throw new Error('ticket-desk: invalid Slack thread id')
  return {
    file: 'gh',
    args: [
      'workflow',
      'run',
      'deploy-prod.yml',
      '--ref',
      'main',
      '-f',
      `sha=${sha}`,
      '-f',
      `rollback=${rollback ? 'true' : 'false'}`,
      '-f',
      `slack_thread_ts=${threadTs}`,
    ],
  }
}
