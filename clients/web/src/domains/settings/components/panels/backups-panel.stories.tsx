/**
 * The Backups tab of the debug page for a self-hosted assistant: the on/off
 * switch with the last and next backup, above the list, which mixes scheduled
 * backups with the ones the CLI makes. Between them is the switch for encrypted
 * backups in Google Drive. Each part fetches its own data, so `beforeEach`
 * answers the daemon's and the gateway's reads from fixtures.
 */
import type { Meta, StoryObj } from "@storybook/react-vite";

import { useAssistantLifecycleStore } from "@/assistant/lifecycle-store";
import { BackupsPanel } from "@/domains/settings/components/panels/backups-panel";
import { client as daemonClient } from "@/generated/daemon/client.gen";
import type { BackupStatusGetResponse } from "@/generated/daemon/types.gen";
import { client as gatewayClient } from "@/generated/gateway/client.gen";
import type { AssistantBackupsDriveGetResponse } from "@/generated/gateway/types.gen";
import { setSelfHostedConnection } from "@/lib/self-hosted/connection";
import { fixtureNotFound, stubClientFetch } from "@/lib/stub-client-fetch";
import { useResolvedAssistantsStore } from "@/stores/resolved-assistants-store";

const LOCAL_DIR = "/home/story/.vellum/backups/local";
const CLI_DIR = "/home/story/.local/share/vellum/backups";

const BACKUPS = {
  local: {
    snapshots: ["20260916-030000", "20260915-030000", "20260914-030000"].map(
      (stamp, index) => ({
        path: `${LOCAL_DIR}/backup-${stamp}.vbundle`,
        filename: `backup-${stamp}.vbundle`,
        created_at: `2026-09-${16 - index}T03:00:00.000Z`,
        size_bytes: 1_720_000_000 - index * 15_000_000,
        encrypted: false,
      }),
    ),
  },
  offsite: [],
  cli: {
    snapshots: [
      {
        path: `${CLI_DIR}/story-pre-upgrade-2026-09-15T18-20-07-512Z.vbundle`,
        filename: "story-pre-upgrade-2026-09-15T18-20-07-512Z.vbundle",
        created_at: "2026-09-15T18:20:07.512Z",
        size_bytes: 1_690_000_000,
        encrypted: false,
        kind: "pre-upgrade",
      },
    ],
  },
};

const STATUS: BackupStatusGetResponse = {
  enabled: true,
  intervalHours: 24,
  retention: 3,
  lastRunAt: "2026-09-16T03:00:00.000Z",
  nextRunAt: "2099-09-17T03:00:00.000Z",
  localDir: LOCAL_DIR,
  localSnapshotCount: 3,
  offsiteEnabled: false,
  offsite: [],
};

const DRIVE_OFF: AssistantBackupsDriveGetResponse = {
  enabled: false,
  account: null,
  backups: [],
  uploading: false,
  sent_bytes: null,
  total_bytes: null,
  error: null,
};

const DRIVE_ON: AssistantBackupsDriveGetResponse = {
  ...DRIVE_OFF,
  enabled: true,
  account: "story@example.com",
  backups: ["2026-09-16T03:04:00.000Z", "2026-08-17T03:04:00.000Z"].map(
    (created_at, index) => ({
      name: `backup-${index}.vbundle.enc`,
      created_at,
      size_bytes: 1_720_000_000,
    }),
  ),
};

const RECOVERY_KEY =
  "EXAM PLE0 1111 2222 3333 4444 5555 6666 7777 8888 9999 AAAA BBBB CCCC DDDD EEEE";

function stubDrive(drive: AssistantBackupsDriveGetResponse) {
  return stubClientFetch(gatewayClient, (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/backups/recovery-key")) {
      return Response.json({ key: RECOVERY_KEY });
    }
    return pathname.endsWith("/backups/drive")
      ? Response.json(drive)
      : fixtureNotFound();
  });
}

const GOOGLE_CONNECTION = {
  id: "google",
  account_info: "story@example.com",
  granted_scopes: ["https://www.googleapis.com/auth/drive"],
  status: "active",
};

function stubDaemon(status: BackupStatusGetResponse, backups: object) {
  return stubClientFetch(daemonClient, (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/backup/status")) {
      return Response.json(status);
    }
    if (pathname.endsWith("/oauth/apps")) {
      return Response.json({ apps: [{ id: "app" }] });
    }
    if (pathname.endsWith("/connections")) {
      return Response.json({ connections: [GOOGLE_CONNECTION] });
    }
    return pathname.endsWith("/backups")
      ? Response.json(backups)
      : fixtureNotFound();
  });
}

const meta = {
  title: "Settings/BackupsPanel",
  component: BackupsPanel,
  parameters: { layout: "padded" },
  beforeEach: () => {
    // With its own address set, the list never asks the platform.
    setSelfHostedConnection({ url: "https://storybook.invalid", token: null });
    const restoreDaemon = stubDaemon(STATUS, BACKUPS);
    const restoreDrive = stubDrive(DRIVE_ON);
    const { assistantState } = useAssistantLifecycleStore.getState();
    const { activeAssistantId } = useResolvedAssistantsStore.getState();
    useAssistantLifecycleStore.setState({
      assistantState: { kind: "self_hosted" },
    });
    useResolvedAssistantsStore.setState({ activeAssistantId: "story" });
    return () => {
      setSelfHostedConnection(null);
      restoreDaemon();
      restoreDrive();
      useAssistantLifecycleStore.setState({ assistantState });
      useResolvedAssistantsStore.setState({ activeAssistantId });
    };
  },
} satisfies Meta<typeof BackupsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Daily and Drive backups on, with three of them and one made before an upgrade. */
export const On: Story = {};

/** Drive backups off, ready to turn on. */
export const DriveOff: Story = { beforeEach: () => stubDrive(DRIVE_OFF) };

/** The first upload to Drive. */
export const DriveUploading: Story = {
  beforeEach: () =>
    stubDrive({
      ...DRIVE_ON,
      backups: [],
      uploading: true,
      sent_bytes: 700_000_000,
      total_bytes: 1_720_000_000,
    }),
};

/** The last upload to Drive failed. */
export const DriveFailed: Story = {
  beforeEach: () =>
    stubDrive({
      ...DRIVE_ON,
      error: "The user's Drive storage quota has been exceeded.",
    }),
};

/** Backups off and none made yet. */
export const OffAndEmpty: Story = {
  beforeEach: () => {
    const restoreDaemon = stubDaemon(
      { ...STATUS, enabled: false, lastRunAt: null, nextRunAt: null },
      { local: { snapshots: [] }, offsite: [], cli: { snapshots: [] } },
    );
    const restoreDrive = stubDrive(DRIVE_OFF);
    return () => {
      restoreDrive();
      restoreDaemon();
    };
  },
};
