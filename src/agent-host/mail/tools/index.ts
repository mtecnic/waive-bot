import type { AttachmentService } from '../../attachments/types';
import type { AnyToolSpec } from '../../contracts';
import { createMailSendTool } from '../send';
import type { MailOutbox, MailReadApi } from '../types';
import { mailAttachmentTool, mailReadTool, mailSearchTool } from './read';
import { mailAttachTool, mailDraftTool, mailOrganiseTool } from './write';

export interface MailToolsDeps {
  mail: MailReadApi;
  outbox: MailOutbox;
  attachments: AttachmentService;
}

/**
 * The mail tools a bot can be given: mail_search, mail_read,
 * mail_attachment, mail_organise, mail_draft, mail_attach and mail_send.
 *
 * Each is offered only to a bot the owner granted that use for at least one
 * mailbox (`available` reads the grants), so a bot with no mailbox sees no
 * mail tool at all, and a call for a tool that was not offered is answered
 * by the executor as a tool that does not exist (P-325; the earlier project registered its mail tools only once mail was set up, for the same
 * reason). Every call then checks the grant again for the one mailbox it
 * names: being offered a tool is not permission for every mailbox.
 */
export function createMailTools(deps: MailToolsDeps): AnyToolSpec[] {
  return [
    mailSearchTool({ mail: deps.mail }),
    mailReadTool({ mail: deps.mail }),
    mailAttachmentTool({ mail: deps.mail, outbox: deps.outbox }),
    mailOrganiseTool({ mail: deps.mail }),
    mailDraftTool({ outbox: deps.outbox }),
    mailAttachTool({ outbox: deps.outbox, attachments: deps.attachments }),
    createMailSendTool({ outbox: deps.outbox }),
  ];
}
