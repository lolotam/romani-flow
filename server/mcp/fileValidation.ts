/**
 * The validation of an uploaded file.
 *
 * The name and the type of a file are claims, not facts. The content decides
 * whether the claim holds, and the size is checked against the bytes that were
 * really read, so a file that is truncated or that is not what it claims to be
 * never reaches a document.
 */

export interface UploadedFileCheck {
  ok: boolean;
  reason?: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** The structural marks a complete file of a type ends with. */
function isCompletePdf(buffer: Buffer): boolean {
  if (buffer.length < 5 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return false;
  // A complete PDF ends with the end-of-file marker, possibly followed by
  // whitespace. A truncated file does not.
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048)).toString('latin1');
  return tail.includes('%%EOF');
}

function isCompletePng(buffer: Buffer): boolean {
  if (buffer.length < 24) return false;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return false;
  // The last chunk of a complete PNG is IEND.
  return buffer.subarray(buffer.length - 12, buffer.length - 8).toString('latin1') === 'IEND';
}

function isCompleteJpeg(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return false;
  return buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
}

function isCompleteGif(buffer: Buffer): boolean {
  if (buffer.length < 7) return false;
  const header = buffer.subarray(0, 6).toString('latin1');
  if (header !== 'GIF87a' && header !== 'GIF89a') return false;
  return buffer[buffer.length - 1] === 0x3b;
}

function isCompleteWebp(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  if (buffer.subarray(0, 4).toString('latin1') !== 'RIFF') return false;
  if (buffer.subarray(8, 12).toString('latin1') !== 'WEBP') return false;
  // The size in the header is the size of the file without the first eight
  // bytes. A truncated file announces more than it carries.
  const declared = buffer.readUInt32LE(4);
  return declared + 8 <= buffer.length;
}

function looksLikeText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 512);
  for (const byte of sample) if (byte === 0) return false;
  return true;
}

/**
 * The type of a file, decided by its content.
 *
 * A type that is not recognised is null: an unknown file is refused instead of
 * being stored under the type it claims. A text file is only recognised as
 * text when it was prepared as a text file, because a binary file that lost
 * its marks would look like text.
 */
export function detectFileType(buffer: Buffer): string | null {
  if (isCompletePdf(buffer)) return 'application/pdf';
  if (isCompletePng(buffer)) return 'image/png';
  if (isCompleteJpeg(buffer)) return 'image/jpeg';
  if (isCompleteWebp(buffer)) return 'image/webp';
  if (isCompleteGif(buffer)) return 'image/gif';
  return null;
}

export interface ValidateUploadInput {
  buffer: Buffer;
  /** The type the handoff was prepared with. */
  declaredMimeType: string;
  /** The size the handoff was prepared with. */
  declaredSizeBytes: number;
  /** The largest file the deployment accepts. */
  maxBytes: number;
  /** The types the deployment accepts. */
  allowedTypes: string[];
}

/**
 * Checks an uploaded file against the handoff it belongs to.
 *
 * The bytes decide the type and the size: the file has to be complete, its
 * content has to match the prepared type, and it may not be larger than the
 * prepared size or than the limit of the deployment.
 */
export function validateUploadedFile(input: ValidateUploadInput): UploadedFileCheck {
  const { buffer, declaredMimeType, declaredSizeBytes, maxBytes, allowedTypes } = input;

  if (buffer.length === 0) return { ok: false, reason: 'The uploaded file is empty.' };
  if (buffer.length > maxBytes) return { ok: false, reason: 'The file is larger than the upload limit.' };
  if (buffer.length > declaredSizeBytes) {
    return { ok: false, reason: 'The file is larger than the prepared size.' };
  }

  // A text file is judged by its content, and a binary file by its marks.
  const preparedAsText = declaredMimeType === 'text/plain' || declaredMimeType === 'text/csv';
  let detected: string | null;
  if (preparedAsText) {
    if (!looksLikeText(buffer)) {
      return { ok: false, reason: 'The file content does not match the prepared file type.' };
    }
    detected = declaredMimeType;
  } else {
    detected = detectFileType(buffer);
  }

  if (!detected) {
    return { ok: false, reason: 'The file content is not a complete supported document.' };
  }
  if (!allowedTypes.includes(detected)) {
    return { ok: false, reason: 'This file type is not allowed.' };
  }
  if (declaredMimeType && declaredMimeType !== detected) {
    return { ok: false, reason: 'The file content does not match the prepared file type.' };
  }

  return { ok: true, mimeType: detected, sizeBytes: buffer.length };
}
