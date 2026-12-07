// Shared REST ownership check for checkpoint admission and review publication.
export const appId = (value) => /^[1-9][0-9]*$/.test(String(value || '')) ? String(value) : '';

export function ownedGithubComment(comment, env = process.env) {
  if (comment.user?.type !== 'Bot') return false;
  const performedBy = comment.performed_via_github_app?.id;
  if (performedBy != null) {
    return Boolean(appId(env.OCR_GITHUB_APP_ID)) && appId(performedBy) === appId(env.OCR_GITHUB_APP_ID);
  }
  return Boolean(env.OCR_BOT_LOGIN) && comment.user?.login === env.OCR_BOT_LOGIN;
}
