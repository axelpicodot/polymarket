'use server';

import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';

export interface KeyState {
  error: string | null;
  /**
   * The freshly minted secret. It exists only in this response, is rendered
   * once, and is never stored anywhere the dashboard can read again.
   */
  issued: string | null;
}

export async function createKey(_prev: KeyState, formData: FormData): Promise<KeyState> {
  const label = String(formData.get('label') ?? '').trim();
  if (!label) return { error: 'Donnez un libellé : une clé sans nom est une clé qu’on n’ose plus révoquer.', issued: null };

  try {
    const { key } = await api.createKey(label);
    revalidatePath('/keys');
    return { error: null, issued: key };
  } catch (err) {
    return { error: (err as Error).message, issued: null };
  }
}

export async function revokeKey(formData: FormData): Promise<void> {
  const id = String(formData.get('key_id') ?? '');
  await api.revokeKey(id);
  revalidatePath('/keys');
}
