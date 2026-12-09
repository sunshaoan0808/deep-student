/**
 * 打开文件预览窗（PDF / 图片 / 其他可预览文件）。
 *
 * 笔记工作区的文件树里 file 叶子不属于标签页体系：激活时直接开文件预览窗口，
 * 与 Files 应用双击的行为保持一致（同一 instanceKey 复用同一个窗口）。
 */

import { workbenchBus } from '../../core/workbenchBus';
import { FILE_PREVIEW_APP_TYPE_ID } from '../content/typeMap';

export function openFilePreview(fileId: string): string | null {
  const id = typeof fileId === 'string' ? fileId.trim() : '';
  if (!id) return null;
  return workbenchBus.launch({
    typeId: FILE_PREVIEW_APP_TYPE_ID,
    instanceKey: id,
    reason: 'files',
  });
}
