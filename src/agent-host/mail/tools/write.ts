import { basename } from 'node:path';
import { z } from 'zod';
import { attachmentLimits } from '../../../shared/attachmentLimits';
import type { MailDraft, MailProviderKind } from '../../../shared/mail';
import { EmailAddress, IMAP_LABEL_PATTERN } from '../../../shared/mail';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { RefusedBeforeAsking } from '../../tools/refusals';
import { readOutgoingFile } from '../outgoingAttachments';
import { hashPayload } from '../payload';
import type { AttachmentService } from '../../attachments/types';
import type { MailModification, MailOutbox, MailReadApi } from '../types';
import { accessOf, chooseMailbox, failure, formatSize, mailboxAllows, oneLine, refusal, TOOL_LIMITS } from './common';

/**
 * The tools that change something short of sending: labels and moves,
 * drafts, and the files on a draft. A draft leaves nothing and changes
 * nothing outside the app except a copy in the mailbox's own Drafts folder;
 * sending is a separate tool with a separate, stricter approval (../send).
 */

const MailboxArg = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional().describe('Which mailbox, by its id. Leave out when this bot has only one.');
const DraftIdArg = z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/);
const NO_DRAFT = 'There is no draft with that id that this bot wrote. Use the id mail_draft returned.';

// ---------------------------------------------------------------------------
// mail_organise
// ---------------------------------------------------------------------------

const Label = z.string().min(1).max(100);
const OrganiseArgs = z.object({
  mailbox: MailboxArg,
  message_ids: z.array(z.string().min(1).max(512)).min(1).max(50).describe('Ids of the messages to change, as mail_search returned them.'),
  add_labels: z.array(Label).max(10).optional(),
  remove_labels: z.array(Label).max(10).optional(),
  move_to: z.string().min(1).max(100).optional().describe('"archive", "trash", "junk", "inbox", or the name of a folder.'),
  mark_read: z.boolean().optional().describe('true marks the messages as read, false as unread.'),
});
type OrganiseArgs = z.infer<typeof OrganiseArgs>;

function modificationOf(args: OrganiseArgs): MailModification | null {
  const change: MailModification = {
    ...(args.add_labels !== undefined && args.add_labels.length > 0 ? { addLabels: [...args.add_labels] } : {}),
    ...(args.remove_labels !== undefined && args.remove_labels.length > 0 ? { removeLabels: [...args.remove_labels] } : {}),
    ...(args.move_to !== undefined ? { moveTo: args.move_to } : {}),
    ...(args.mark_read !== undefined ? { markRead: args.mark_read } : {}),
  };
  return Object.keys(change).length === 0 ? null : change;
}

function changeWords(change: MailModification): string {
  const parts: string[] = [];
  if (change.addLabels !== undefined) parts.push(`add the label${change.addLabels.length === 1 ? '' : 's'} ${change.addLabels.join(', ')}`);
  if (change.removeLabels !== undefined) parts.push(`remove the label${change.removeLabels.length === 1 ? '' : 's'} ${change.removeLabels.join(', ')}`);
  if (change.moveTo !== undefined) parts.push(`move to ${change.moveTo}`);
  if (change.markRead !== undefined) parts.push(change.markRead ? 'mark as read' : 'mark as unread');
  return parts.join('; ');
}

/** Labels this kind of mailbox cannot store. Only a mailbox reached by server name and password is this strict. */
function badLabels(provider: MailProviderKind, change: MailModification): string[] {
  if (provider !== 'imap') return [];
  return [...(change.addLabels ?? []), ...(change.removeLabels ?? [])].filter((label) => !IMAP_LABEL_PATTERN.test(label));
}

function labelRefusal(bad: readonly string[]): ToolOutput {
  const names = bad.map((label) => `"${oneLine(label, 60)}"`).join(', ');
  return refusal(
    `This mailbox cannot store the label ${names}: here a label can only use letters, digits, dots, dashes and underscores, without spaces. Use a dash in place of each space (for example "needs-reply") and call again.`,
    false,
    'Not done: this mailbox cannot store a label with a space in it',
  );
}

export function mailOrganiseTool(deps: { mail: MailReadApi }): ToolSpec<OrganiseArgs> {
  const NOTHING = 'The call names no change. Give at least one of add_labels, remove_labels, move_to or mark_read.';
  return {
    name: 'mail_organise',
    description:
      'Tidies messages in a mailbox: adds or removes labels, moves them (archive, trash, junk, inbox or a folder) or marks them read or unread. ' +
      'It never deletes for good and never sends anything.',
    category: 'mail',
    effect: 'write',
    schema: OrganiseArgs,
    ...TOOL_LIMITS,
    network: 'egress',
    contentKind: 'external',
    available: (ctx) => ctx.configured.mail.organise,

    approval(args, ctx): Promise<ApprovalDescriptor | null> {
      const chosen = chooseMailbox(ctx, 'organise', args.mailbox);
      if (!chosen.ok) throw new RefusedBeforeAsking(chosen.output);
      const change = modificationOf(args);
      if (change === null) throw new RefusedBeforeAsking(refusal(NOTHING, false, 'Not done: the call named no change'));
      const { mailbox } = chosen;
      // Refused before anybody is asked: the owner must never be invited to allow a change the mailbox will turn down.
      const bad = badLabels(mailbox.provider, change);
      if (bad.length > 0) throw new RefusedBeforeAsking(labelRefusal(bad));
      const messageIds = [...new Set(args.message_ids)];
      return Promise.resolve({
        kind: 'mail-change',
        action: 'mail-organise',
        ruleKey: `mail:organise:${mailbox.id}`,
        summary: `In ${mailbox.address}: ${changeWords(change)} for ${messageIds.length} message${messageIds.length === 1 ? '' : 's'}`.slice(0, 500),
        payload: { tool: 'mail_organise', mailboxId: mailbox.id, mailbox: mailbox.address, messageIds, change },
        reason: 'The bot wants to tidy these messages. Nothing is deleted for good and nothing is sent.',
        alwaysAllowOffered: true,
      });
    },

    async run(args, ctx): Promise<ToolOutput> {
      const chosen = chooseMailbox(ctx, 'organise', args.mailbox);
      if (!chosen.ok) return chosen.output;
      const change = modificationOf(args);
      if (change === null) return refusal(NOTHING, false, 'Not done: the call named no change');
      const { mailbox } = chosen;
      const bad = badLabels(mailbox.provider, change);
      if (bad.length > 0) return labelRefusal(bad);
      const messageIds = [...new Set(args.message_ids)];
      let changed: number;
      try {
        changed = (await deps.mail.organise(accessOf(ctx), { mailboxId: mailbox.id, messageIds }, change)).changed;
      } catch (err) {
        return failure(err, 'Changing the messages');
      }
      // Identifiers and a hash of what was asked; never a subject or a sender.
      await ctx.services.audit
        .append({
          kind: 'mail',
          botId: ctx.botId,
          runId: ctx.runId.slice(0, 96),
          tool: 'mail_organise',
          action: 'mail-organise',
          status: 'organised',
          resource: `mailbox:${mailbox.id}`,
          detail: `messages ${messageIds.length}; changed ${changed}`,
          payloadHash: hashPayload({ mailboxId: mailbox.id, messageIds, change }),
        })
        .catch(() => undefined);
      const missed = messageIds.length - changed;
      return {
        ok: true,
        modelText: `Done for ${changed} of ${messageIds.length} message${messageIds.length === 1 ? '' : 's'} in mailbox ${mailbox.id}: ${changeWords(change)}.${missed > 0 ? ` ${missed} could not be found any more.` : ''}`,
        summary: `Tidied ${changed} message${changed === 1 ? '' : 's'}`,
        ui: { kind: 'mail', mailboxId: mailbox.id, change: 'organised' },
        // A count of what was tidied: nothing anybody else wrote.
        meta: { spillExempt: true, outside: 'none' },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// mail_draft
// ---------------------------------------------------------------------------

const Recipients = z.array(EmailAddress).max(100);
const DraftArgs = z.object({
  mailbox: MailboxArg,
  draft_id: DraftIdArg.optional().describe('Leave out to write a new draft. Give the id of an earlier draft to replace its content.'),
  to: Recipients.describe('Addresses the message goes to, each as plain name@example.com.'),
  cc: Recipients.optional(),
  bcc: Recipients.optional(),
  subject: z.string().max(998),
  text: z.string().max(400_000).describe('The whole message as plain text.'),
  in_reply_to: z.string().max(998).optional().describe('When this answers a message: that message\'s id, as mail_search or mail_read gave it.'),
});
type DraftArgs = z.infer<typeof DraftArgs>;

function draftLines(draft: MailDraft): string {
  return [
    `Draft ${draft.id} for mailbox ${draft.mailboxId}:`,
    `  to: ${draft.to.join(', ') || '(nobody yet)'}`,
    ...(draft.cc.length > 0 ? [`  cc: ${draft.cc.join(', ')}`] : []),
    ...(draft.bcc.length > 0 ? [`  bcc: ${draft.bcc.join(', ')}`] : []),
    `  subject: ${oneLine(draft.subject, 300)}`,
    `  text: ${draft.text.length} characters`,
    ...(draft.attachments.length > 0 ? ['  files:', ...draft.attachments.map((file) => `    - ${file.name} (${formatSize(file.sizeBytes)}, sha256 ${file.sha256})`)] : []),
    'Nothing has been sent. To send it, call mail_send with this draft id; the owner is then shown the whole message and decides.',
  ].join('\n');
}

/** The draft a call names, if this bot wrote it. Another bot's draft and the owner's own look exactly like one that does not exist. */
async function ownDraft(outbox: MailOutbox, ctx: ToolRunContext, id: string): Promise<MailDraft | null> {
  const draft = await outbox.get(id);
  return draft !== null && draft.botId === ctx.botId && draft.state !== 'discarded' ? draft : null;
}

export function mailDraftTool(deps: { outbox: MailOutbox }): ToolSpec<DraftArgs> {
  const target = async (args: DraftArgs, ctx: ToolRunContext): Promise<{ ok: true; mailboxId: string; address: string; existing: MailDraft | null } | { ok: false; output: ToolOutput }> => {
    let existing: MailDraft | null = null;
    if (args.draft_id !== undefined) {
      existing = await ownDraft(deps.outbox, ctx, args.draft_id);
      if (existing === null) return { ok: false, output: refusal(NO_DRAFT, false, 'Not saved: no such draft') };
      if (existing.state === 'sent') return { ok: false, output: refusal('That message has already been sent, so it cannot be changed. Write a new draft instead.', true, 'Not saved: it was already sent') };
    }
    const chosen = chooseMailbox(ctx, 'draft', args.mailbox ?? existing?.mailboxId);
    if (!chosen.ok) return chosen;
    if (existing !== null && existing.mailboxId !== chosen.mailbox.id) {
      return { ok: false, output: refusal('A draft stays with the mailbox it was written for. Write a new draft for the other mailbox.', true, 'Not saved: the draft belongs to another mailbox') };
    }
    return { ok: true, mailboxId: chosen.mailbox.id, address: chosen.mailbox.address, existing };
  };

  return {
    name: 'mail_draft',
    description:
      'Writes a draft message, or replaces the content of one written earlier. A draft is not sent: it is kept here (and in the mailbox\'s Drafts folder where the mail service has one) ' +
      'until mail_send is called and the owner agrees. Returns the draft id.',
    category: 'mail',
    effect: 'write',
    schema: DraftArgs,
    ...TOOL_LIMITS,
    maxInputBytes: 1_700_000,
    network: 'egress',
    contentKind: 'external',
    available: (ctx) => ctx.configured.mail.draft,

    async approval(args, ctx): Promise<ApprovalDescriptor | null> {
      const where = await target(args, ctx);
      if (!where.ok) throw new RefusedBeforeAsking(where.output);
      return {
        kind: 'tool-call',
        action: 'mail-draft',
        ruleKey: `mail:draft:${where.mailboxId}`,
        summary: `${where.existing === null ? 'Write' : 'Change'} a draft in ${where.address}: "${oneLine(args.subject, 120)}"`,
        payload: {
          tool: 'mail_draft',
          mailboxId: where.mailboxId,
          ...(args.draft_id !== undefined ? { draftId: args.draft_id } : {}),
          to: args.to,
          cc: args.cc ?? [],
          bcc: args.bcc ?? [],
          subject: args.subject,
          text: args.text,
          ...(args.in_reply_to !== undefined ? { inReplyTo: args.in_reply_to } : {}),
        },
        reason: 'The bot wants to keep this as a draft. A draft is not sent.',
        alwaysAllowOffered: true,
      };
    },

    async run(args, ctx): Promise<ToolOutput> {
      const where = await target(args, ctx);
      if (!where.ok) return where.output;
      let draft: MailDraft;
      try {
        draft = await deps.outbox.save(
          {
            ...(args.draft_id !== undefined ? { id: args.draft_id } : {}),
            mailboxId: where.mailboxId,
            to: args.to,
            cc: args.cc ?? [],
            bcc: args.bcc ?? [],
            subject: args.subject,
            text: args.text,
            ...(args.in_reply_to !== undefined ? { inReplyTo: args.in_reply_to } : {}),
          },
          'bot',
          ctx.botId,
        );
      } catch (err) {
        return failure(err, 'Saving the draft');
      }
      return {
        ok: true,
        modelText: draftLines(draft),
        summary: `${where.existing === null ? 'Wrote' : 'Changed'} a draft: "${oneLine(draft.subject, 80)}"`,
        ui: { kind: 'mail', mailboxId: draft.mailboxId, draftId: draft.id, change: 'drafted' },
        // The bot's own draft, read back to it: nothing anybody else wrote.
        meta: { spillExempt: true, outside: 'none' },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// mail_attach
// ---------------------------------------------------------------------------

const AttachArgs = z.object({
  draft_id: DraftIdArg.describe('The draft to change, as mail_draft returned it.'),
  path: z.string().min(1).max(4096).optional().describe('A file in your folder to add to the draft.'),
  remove: z.string().min(1).max(255).optional().describe('The name or the sha256 of a file to take off the draft.'),
});
type AttachArgs = z.infer<typeof AttachArgs>;

export function mailAttachTool(deps: { outbox: MailOutbox; attachments: AttachmentService }): ToolSpec<AttachArgs> {
  const ONE_OF = 'Give either "path" (a file to add) or "remove" (a file to take off), not both and not neither.';

  type Plan =
    | { ok: true; draft: MailDraft; add: { abs: string; rel: string; name: string; sizeBytes: number; sha256: string } }
    | { ok: true; draft: MailDraft; remove: MailDraft['attachments'][number] }
    | { ok: false; output: ToolOutput };

  const plan = async (args: AttachArgs, ctx: ToolRunContext): Promise<Plan> => {
    if ((args.path === undefined) === (args.remove === undefined)) return { ok: false, output: refusal(ONE_OF, false, 'Not done: the call was not clear') };
    const draft = await ownDraft(deps.outbox, ctx, args.draft_id);
    if (draft === null) return { ok: false, output: refusal(NO_DRAFT, false, 'Not done: no such draft') };
    if (draft.state === 'sent') return { ok: false, output: refusal('That message has already been sent, so it cannot be changed.', true, 'Not done: it was already sent') };
    if (!mailboxAllows(ctx, draft.mailboxId, 'draft')) return { ok: false, output: refusal('This bot may not write drafts for that mailbox.', true, 'Not done: this bot may not write drafts for that mailbox') };

    if (args.remove !== undefined) {
      const wanted = args.remove.trim();
      const file = draft.attachments.find((entry) => entry.sha256 === wanted.toLowerCase() || entry.name === wanted);
      if (file === undefined) return { ok: false, output: refusal('There is no file with that name or hash on the draft.', false, 'Not done: no such file on the draft') };
      return { ok: true, draft, remove: file };
    }

    // The path is turned into a real one and checked before the owner is asked anything (E15): outside the
    // bot's folders, through a link or with "..", or a file from mail the owner never handed over, stops here.
    const file = await readOutgoingFile({
      path: args.path as string,
      botId: ctx.botId,
      workspace: ctx.workspace,
      maxFileBytes: attachmentLimits(ctx.services.settings()).maxFileBytes,
      isQuarantinedMail: (sha256) => deps.attachments.isQuarantinedMail(sha256),
      isReleased: (sha256, botId) => deps.outbox.isReleased(sha256, botId),
    });
    if (!file.ok) return { ok: false, output: refusal(file.message, file.code !== 'unreadable', 'Not attached: that file cannot be sent') };
    return { ok: true, draft, add: { abs: file.abs, rel: file.rel, name: basename(file.abs), sizeBytes: file.sizeBytes, sha256: file.sha256 } };
  };

  return {
    name: 'mail_attach',
    description:
      'Adds a file from your folder to a draft, or takes one off. The file is sent exactly as it is on disk at the moment of sending. ' +
      'Only files in the folders this bot may use can be attached; a file that arrived by mail can be attached only after the owner handed it to this bot.',
    category: 'mail',
    effect: 'write',
    schema: AttachArgs,
    ...TOOL_LIMITS,
    network: 'egress',
    contentKind: 'external',
    available: (ctx) => ctx.configured.mail.draft,

    async approval(args, ctx): Promise<ApprovalDescriptor | null> {
      const planned = await plan(args, ctx);
      if (!planned.ok) throw new RefusedBeforeAsking(planned.output);
      const { draft } = planned;
      const adding = 'add' in planned;
      const file = adding ? planned.add : planned.remove;
      return {
        kind: 'tool-call',
        action: 'mail-draft',
        ruleKey: `mail:draft:${draft.mailboxId}`,
        summary: `${adding ? 'Add the file' : 'Take the file'} "${oneLine(file.name, 120)}" ${adding ? 'to' : 'off'} the draft "${oneLine(draft.subject, 80)}"`,
        payload: {
          tool: 'mail_attach',
          mailboxId: draft.mailboxId,
          draftId: draft.id,
          ...(adding ? { add: { path: planned.add.abs, name: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256 } } : { remove: { name: file.name, sha256: file.sha256 } }),
        },
        reason: adding ? 'The bot wants this file to go with the draft. Nothing is sent yet.' : 'The bot wants to take this file off the draft.',
        alwaysAllowOffered: true,
      };
    },

    async run(args, ctx): Promise<ToolOutput> {
      const planned = await plan(args, ctx);
      if (!planned.ok) return planned.output;
      let draft: MailDraft;
      try {
        if ('add' in planned) {
          draft = await deps.outbox.attach(planned.draft.id, { abs: planned.add.abs, name: planned.add.name }, ctx.botId);
        } else {
          const current = planned.draft;
          draft = await deps.outbox.save(
            { id: current.id, mailboxId: current.mailboxId, to: current.to, cc: current.cc, bcc: current.bcc, subject: current.subject, text: current.text, ...(current.inReplyTo !== undefined ? { inReplyTo: current.inReplyTo } : {}), removeAttachments: [planned.remove.sha256] },
            'bot',
            ctx.botId,
          );
        }
      } catch (err) {
        return failure(err, 'Changing the files on the draft');
      }
      return {
        ok: true,
        modelText: draftLines(draft),
        summary: 'add' in planned ? `Attached ${oneLine(planned.add.name, 80)}` : `Took ${oneLine(planned.remove.name, 80)} off the draft`,
        ui: { kind: 'mail', mailboxId: draft.mailboxId, draftId: draft.id, change: 'drafted' },
        ...('add' in planned ? { meta: { read: [planned.add.abs], spillExempt: true, outside: 'none' as const } } : { meta: { spillExempt: true, outside: 'none' as const } }),
      };
    },
  };
}
