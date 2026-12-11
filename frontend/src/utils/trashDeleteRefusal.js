// The server refuses a delete from Trash on an account whose provider is never sent EXPUNGE (QQ
// Mail, backend routes/mail.js refuseTrashDelete): that Trash is emptied in the provider's web mail.
// Returns the notification body that says so, or null when the failure was something else. `err` is
// a rejected single delete (api.js keeps the server's code); `result` a bulk-delete response.
export function trashDeleteRefusalBody(t, { err, result } = {}) {
  if (err?.code === 'trash_delete_unsupported' || result?.trashDeleteUnsupported?.length) {
    return t('messageList.deleted.trashUnsupported');
  }
  return null;
}
