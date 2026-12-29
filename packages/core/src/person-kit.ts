/**
 * What `dop connect` and `dop helper` need in the person's own terminal (the client build bundles only this): their
 * CLIs' sign-ins, the list they share, and the small helper that answers dop over a unix socket. No store, no model.
 */
export { LocalHostHelper, SocketHostHelper, HostHelperError, hostHelperServer, helperExec, type HelperHello } from './host-helper.js';
export { PersonHelper, readHelperConfig, writeShared, helperConfigPath, helperAuditPath, type Shared, type HelperConfig } from './person-helper.js';
export { scanCliSignIns, sourceSecret, describeSource, homeOwnerProblem, sameSource, cliExec, type CliScan, type CliSignIn } from './cli-creds.js';
export { encryptCredsFile, decryptCredsFile, readCredsHeader, keepIds, newItemId, CredsFileError, PASSWORD_MIN, type CredsItem } from './creds-file.js';
