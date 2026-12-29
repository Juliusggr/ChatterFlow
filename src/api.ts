import { invoke } from "@tauri-apps/api/core";
import type { Model } from "./types";

export type SyncReport = {
  model: Model;
  transactions_upserted: number;
};

export function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) {
    return error;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) {
      return message;
    }
  }
  return "No se pudo completar la operación";
}

export type TimeRange = "yesterday" | "today" | "thisWeek" | "thisMonth";
export type EarningsBasis = "net" | "gross";

export type FanAccountCount = {
  modelId: string;
  name: string;
  fans: number | null;
};

export type FanCounts = {
  total: number | null;
  accounts: FanAccountCount[];
};

export type SavedAccountRole = "owner" | "admin" | "chatter" | "dropper";

export type SavedAccountSummary = {
  id: string;
  username: string;
  fullName: string;
  role: SavedAccountRole;
  lastUsedAt: string;
};

export type SavedAccountCredentials = {
  id: string;
  username: string;
  password: string;
};

export function listSavedAccounts(): Promise<SavedAccountSummary[]> {
  return invoke("list_saved_accounts");
}

export function saveAccountCredentials(input: {
  id: string;
  username: string;
  fullName: string;
  role: SavedAccountRole;
  password: string;
}): Promise<void> {
  return invoke("save_account_credentials", input);
}

export function getSavedAccountCredentials(id: string): Promise<SavedAccountCredentials | null> {
  return invoke("get_saved_account_credentials", { id });
}

export function removeSavedAccount(id: string): Promise<void> {
  return invoke("remove_saved_account", { id });
}

export function setSupabaseSession(
  accessToken: string | null,
  userId: string | null,
  role: string | null,
): Promise<void> {
  return invoke("set_supabase_session", { accessToken, userId, role });
}

export function getModels(): Promise<Model[]> {
  return invoke("get_models");
}

export function refreshModels(force = true): Promise<Model[]> {
  return invoke("refresh_models", { force });
}

export function setAppTheme(dark: boolean): Promise<void> {
  return invoke("set_app_theme", { dark });
}

export function openModelSession(modelId: string | null): Promise<Model> {
  return invoke("open_model_session", { modelId });
}

export function deleteModel(id: string): Promise<void> {
  return invoke("delete_model", { id });
}

export function syncModelData(id: string): Promise<SyncReport> {
  return invoke("sync_model_data", { id });
}

export type MessageBarPlacement = "top" | "sidebar";

export type MessageTabsState = {
  openModelIds: string[];
  activeModelId: string | null;
  barPlacement: MessageBarPlacement;
  insightsOpen: boolean;
  notificationsOpen: boolean;
};

export function openMessages(modelId: string, fanId?: string): Promise<void> {
  return invoke("open_messages", fanId ? { modelId, fanId } : { modelId });
}

export type OnlineFan = {
  id: string;
  name: string;
  username: string;
  online: boolean;
};

export function listChatPresence(modelId: string): Promise<OnlineFan[]> {
  return invoke("list_chat_presence", { modelId });
}

export function listOnlineFans(modelId: string, offset: number, inbox: boolean) {
  return invoke<{ fans: OnlineFan[]; next: number | null; inbox: boolean }>(
    "list_online_fans", { modelId, offset, inbox },
  );
}

export function openFanChat(modelId: string, fanId: string): Promise<void> {
  return invoke("open_fan_chat", { modelId, fanId });
}

export function getMessageTabs(): Promise<MessageTabsState> {
  return invoke("get_message_tabs");
}

export function setMessageBarPlacement(placement: MessageBarPlacement): Promise<MessageTabsState> {
  return invoke("set_message_bar_placement", { placement });
}

export function setInsightsOpen(open: boolean): Promise<MessageTabsState> {
  return invoke("set_insights_open", { open });
}

export function setNotificationsOpen(open: boolean): Promise<MessageTabsState> {
  return invoke("set_notifications_open", { open });
}

export function setEmojiPickerOpen(open: boolean): Promise<boolean> {
  return invoke("set_emoji_picker_open", { open });
}

export function insertChatEmoji(emoji: string): Promise<void> {
  return invoke("insert_chat_emoji", { emoji });
}

export function selectMessageTab(modelId: string): Promise<void> {
  return invoke("select_message_tab", { modelId });
}

export function closeMessageTab(modelId: string): Promise<void> {
  return invoke("close_message_tab", { modelId });
}

export function fanSelected(modelId: string, ofFanId: string): Promise<void> {
  return invoke("fan_selected", { modelId, ofFanId });
}

export function toggleMuteFan(modelId: string, fanId: string): Promise<boolean> {
  return invoke("toggle_mute_fan", { modelId, fanId });
}

export function getNotificationsMuted(): Promise<boolean> {
  return invoke("get_notifications_muted");
}

export function setNotificationsMuted(muted: boolean): Promise<boolean> {
  return invoke("set_notifications_muted", { muted });
}

export function getMutedFans(modelId: string): Promise<string[]> {
  return invoke("get_muted_fans", { modelId });
}

export type NotificationRecord = {
  id: string;
  modelId: string;
  modelName: string;
  modelUsername: string;
  modelAvatar: string | null;
  fanId: string;
  fanName: string;
  msgId: string;
  eventType: "message" | "tip" | "purchase";
  text: string;
  amount: number | null;
  timestamp: number;
  read: boolean;
  source: "ws" | "poll";
};

export function getNotificationLogs(maxLines = 500): Promise<string> {
  return invoke("get_notification_logs", { maxLines });
}

export function getNotificationLogPath(): Promise<string> {
  return invoke("get_notification_log_path");
}

export function getRecentNotifications(): Promise<NotificationRecord[]> {
  return invoke("get_recent_notifications");
}

export function markNotificationRead(id: string): Promise<NotificationRecord[]> {
  return invoke("mark_notification_read", { id });
}

export function markAllNotificationsRead(): Promise<NotificationRecord[]> {
  return invoke("mark_all_notifications_read");
}

export function clearRecentNotifications(): Promise<NotificationRecord[]> {
  return invoke("clear_recent_notifications");
}

export type VaultItem = {
  id: string;
  kind: string;
  createdAt: string;
  width: number | null;
  height: number | null;
  downloadUrl: string | null;
  thumbUrl: string | null;
};

export type VaultPage = {
  items: VaultItem[];
  hasMore: boolean;
  nextOffset: number;
};

export type VaultDownloadReport = {
  directory: string;
  saved: number;
  failed: string[];
};

export function listVaultMedia(modelId: string, offset: number, kind: "all" | "photo" | "video"): Promise<VaultPage> {
  return invoke("list_vault_media", { modelId, offset, kind });
}

export function downloadVaultMedia(
  modelId: string,
  files: { id: string; kind: string; url: string }[],
): Promise<VaultDownloadReport> {
  return invoke("download_vault_media", { modelId, files });
}

export function prepareForUpdate(): Promise<void> {
  return invoke("prepare_for_update");
}

export type ScriptFolder = {
  id: string;
  name: string;
  modelId: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
};

export type ScriptMediaItem = {
  id: string;
  kind: string;
  thumbUrl: string | null;
};

export type ScriptItem = {
  id: string;
  folderId: string;
  modelId: string | null;
  title: string;
  body: string;
  price: number | null;
  mediaItems: ScriptMediaItem[];
  position: number;
  createdAt: string;
  updatedAt: string;
};

export type ScriptsBundle = {
  folders: ScriptFolder[];
  scripts: ScriptItem[];
  sentScriptIds: string[];
  canManage: boolean;
};

export function listScriptsBundle(
  modelId?: string | null,
  fanPlatformId?: string | null,
): Promise<ScriptsBundle> {
  return invoke("list_scripts_bundle", {
    modelId: modelId ?? null,
    fanPlatformId: fanPlatformId ?? null,
  });
}

export function createScriptFolder(
  name: string,
  modelId?: string | null,
): Promise<ScriptFolder> {
  return invoke("create_script_folder", { name, modelId: modelId ?? null });
}

export function updateScriptFolder(
  id: string,
  name: string,
  modelId?: string | null,
): Promise<ScriptFolder> {
  return invoke("update_script_folder", { id, name, modelId: modelId ?? null });
}

export function deleteScriptFolder(id: string): Promise<void> {
  return invoke("delete_script_folder", { id });
}

export function createScriptItem(
  folderId: string,
  title: string,
  body: string,
  modelId?: string | null,
  price?: number | null,
  mediaItems?: ScriptMediaItem[],
): Promise<ScriptItem> {
  return invoke("create_script_item", {
    folderId,
    title,
    body,
    modelId: modelId ?? null,
    price: price ?? null,
    mediaItems: mediaItems ?? [],
  });
}

export function updateScriptItem(
  id: string,
  folderId: string,
  title: string,
  body: string,
  modelId?: string | null,
  price?: number | null,
  mediaItems?: ScriptMediaItem[],
): Promise<ScriptItem> {
  return invoke("update_script_item", {
    id,
    folderId,
    title,
    body,
    modelId: modelId ?? null,
    price: price ?? null,
    mediaItems: mediaItems ?? [],
  });
}

export function deleteScriptItem(id: string): Promise<void> {
  return invoke("delete_script_item", { id });
}
