/// What the entry form's Fetch does with its two drafts.
///
/// `address` is the pull request field as the address filled it: the text
/// the page is already showing, with its whole selection.
///
/// A token in the token field goes to `onToken`, and nowhere else. The pull
/// request text goes to `onOpen` when it is the reader's choice: a text
/// other than the address's, or a Fetch without a token, which asks for new
/// pushes. A token given beside the address's own text, or beside a blank
/// field, is stored and nothing is opened: the new token asks for
/// everything the address names again.
/// Returns the pull request text the session refused, or null.
export function submitDrafts(
  drafts: { readonly token: string; readonly pull: string },
  address: string,
  onToken: (token: string) => void,
  onOpen: (text: string) => boolean,
): string | null {
  const gaveToken = drafts.token.trim() !== ''
  if (gaveToken) onToken(drafts.token)
  const pull = drafts.pull.trim()
  if (gaveToken && (pull === '' || pull === address.trim())) return null
  return onOpen(drafts.pull) ? null : drafts.pull
}
