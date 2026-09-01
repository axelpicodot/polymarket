import { describe, expect, it } from 'vitest';
import {
  APPROVAL_FOR_ALL_TOPIC,
  APPROVAL_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
  decodeLogs,
  isUnlimitedAmount,
} from '../src/index.js';
import { AGENT, ALICE, MALLORY, NFT, USDC, log, topicAddress, word } from './helpers.js';

describe('event selectors', () => {
  // Pinned against the values every block explorer shows. A drift here would
  // silently blind the guard to a whole class of movement.
  it('matches the canonical ERC-20 / ERC-721 selectors', () => {
    expect(TRANSFER_TOPIC).toBe('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
    expect(APPROVAL_TOPIC).toBe('0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925');
    expect(APPROVAL_FOR_ALL_TOPIC).toBe('0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31');
    expect(TRANSFER_SINGLE_TOPIC).toBe('0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62');
  });
});

describe('isUnlimitedAmount', () => {
  it('flags uint256 max', () => {
    expect(isUnlimitedAmount(2n ** 256n - 1n, 'erc20')).toBe(true);
  });

  it('flags the "half of uint256" variant drainers use', () => {
    expect(isUnlimitedAmount(2n ** 255n, 'erc20')).toBe(true);
  });

  it('does not flag a large but bounded allowance', () => {
    expect(isUnlimitedAmount(10n ** 24n, 'erc20')).toBe(false);
  });

  it('flags uint160 max for Permit2', () => {
    expect(isUnlimitedAmount(2n ** 160n - 1n, 'permit2')).toBe(true);
    expect(isUnlimitedAmount(2n ** 160n - 2n, 'permit2')).toBe(false);
  });
});

describe('decodeLogs', () => {
  it('decodes an ERC-20 transfer', () => {
    const { movements } = decodeLogs([
      log(USDC, [TRANSFER_TOPIC, topicAddress(AGENT), topicAddress(ALICE)], word(1_000_000n)),
    ]);
    expect(movements).toEqual([
      { asset: USDC, from: AGENT, to: ALICE, amount: '1000000', standard: 'erc20' },
    ]);
  });

  it('decodes an ERC-721 transfer by its extra indexed topic', () => {
    const { movements } = decodeLogs([
      log(NFT, [TRANSFER_TOPIC, topicAddress(AGENT), topicAddress(MALLORY), word(42n)]),
    ]);
    expect(movements[0]).toMatchObject({ standard: 'erc721', tokenId: '42', amount: '1' });
  });

  it('decodes an unlimited ERC-20 approval', () => {
    const { approvals } = decodeLogs([
      log(USDC, [APPROVAL_TOPIC, topicAddress(AGENT), topicAddress(MALLORY)], word(2n ** 256n - 1n)),
    ]);
    expect(approvals[0]).toMatchObject({
      token: USDC,
      owner: AGENT,
      spender: MALLORY,
      isUnlimited: true,
      kind: 'erc20',
    });
  });

  it('decodes a bounded ERC-20 approval as bounded', () => {
    const { approvals } = decodeLogs([
      log(USDC, [APPROVAL_TOPIC, topicAddress(AGENT), topicAddress(MALLORY)], word(1_000_000n)),
    ]);
    expect(approvals[0]?.isUnlimited).toBe(false);
    expect(approvals[0]?.amount).toBe('1000000');
  });

  it('treats setApprovalForAll(true) as an unlimited allowance', () => {
    const { approvals } = decodeLogs([
      log(NFT, [APPROVAL_FOR_ALL_TOPIC, topicAddress(AGENT), topicAddress(MALLORY)], word(true)),
    ]);
    expect(approvals[0]).toMatchObject({ isUnlimited: true, kind: 'erc721-all', amount: 'all' });
  });

  it('ignores a revocation — it removes exposure, it does not create it', () => {
    const { approvals } = decodeLogs([
      log(NFT, [APPROVAL_FOR_ALL_TOPIC, topicAddress(AGENT), topicAddress(MALLORY)], word(false)),
    ]);
    expect(approvals).toEqual([]);
  });

  it('decodes an ERC-1155 single transfer', () => {
    const { movements } = decodeLogs([
      log(
        NFT,
        [TRANSFER_SINGLE_TOPIC, topicAddress(MALLORY), topicAddress(AGENT), topicAddress(ALICE)],
        `${word(7n)}${word(3n).slice(2)}` as `0x${string}`,
      ),
    ]);
    expect(movements[0]).toMatchObject({ standard: 'erc1155', tokenId: '7', amount: '3', from: AGENT, to: ALICE });
  });

  it('records every emitting contract, including logs it cannot decode', () => {
    const { emitters } = decodeLogs([
      log(USDC, [TRANSFER_TOPIC, topicAddress(AGENT), topicAddress(ALICE)], word(1n)),
      log(MALLORY, ['0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef']),
    ]);
    expect(emitters).toContain(USDC);
    expect(emitters).toContain(MALLORY);
  });

  it('does not invent movements from an undecodable log', () => {
    const { movements, approvals } = decodeLogs([log(MALLORY, [TRANSFER_TOPIC], '0x')]);
    expect(movements).toEqual([]);
    expect(approvals).toEqual([]);
  });
});
