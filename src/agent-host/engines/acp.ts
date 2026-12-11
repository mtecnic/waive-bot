/**
 * The ACP client lives in `acpClient.ts`; this file keeps the path the rest
 * of the host was written against.
 */
export { ACP_MAX_MESSAGE_CHARS, ACP_MAX_PERMISSION_ASKS, ACP_PROTOCOL_VERSION, ACP_TEXTS, createAcpClient, createStdioAcpTransport } from './acpClient';
export type { AcpClient, AcpClientDeps, AcpPermissionAsk, AcpTransport, StdioAcpTransport } from './acpClient';
