import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:raw-mode/archive': { through: number; noticeSeq?: number }
    'plugin:raw-mode/log': { seq: number; path: string }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface ContentBlockMap {
    audio: { type: 'audio'; mediaType: string; decodedBytes: number; attachment: FileAttachmentRef }
    video: { type: 'video'; mediaType: string; attachment: FileAttachmentRef }
  }
  interface MessageSourceMap {
    'raw-mode-archive': { kind: 'raw-mode-archive' }
  }
}
