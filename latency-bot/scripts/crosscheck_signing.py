#!/usr/bin/env python3
"""Cross-check pm-latency-bot's EIP-712 hashing/signing against py-clob-client.

Builds identical orders (fixed salt + well-known throwaway test key) in both
implementations and compares digests and signatures byte-for-byte, plus the
ClobAuth (L1) signature. Run from latency-bot/:

    python3 scripts/crosscheck_signing.py [path-to-binary]

Requires: pip install py-clob-client
"""
import json
import subprocess
import sys

from py_order_utils.builders import OrderBuilder
from py_order_utils.model import OrderData
from py_order_utils.signer import Signer as OrderSigner
from py_clob_client.signer import Signer as ClobSigner
from py_clob_client.signing.eip712 import sign_clob_auth_message

# Hardhat/Anvil test key #0 — public knowledge, never fund it.
PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
FUNDER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"  # test key #1 address
EXCHANGE = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E"
NEG_RISK_EXCHANGE = "0xC5d563A36AE78145C45a50134d48A1215220f80a"
TOKEN_ID = "79790745352049378874585420346479094868414207799751915199287989408417510744278"
SALT = 123456789
AUTH_TS = 1755700000

BIN = sys.argv[1] if len(sys.argv) > 1 else "target/debug/pm-latency-bot"

CASES = [
    dict(side="BUY", side_int=0, maker_amount=8537110, taker_amount=17530000,
         fee_bps=1000, sig_type=1, neg_risk=False),
    dict(side="SELL", side_int=1, maker_amount=17530000, taker_amount=8537110,
         fee_bps=1000, sig_type=2, neg_risk=False),
    dict(side="BUY", side_int=0, maker_amount=5000000, taker_amount=10000000,
         fee_bps=0, sig_type=0, neg_risk=True),
]


def python_side(case):
    signer = OrderSigner(PK)
    exchange = NEG_RISK_EXCHANGE if case["neg_risk"] else EXCHANGE
    builder = OrderBuilder(exchange, 137, signer, salt_generator=lambda: SALT)
    data = OrderData(
        maker=FUNDER,
        taker="0x0000000000000000000000000000000000000000",
        tokenId=TOKEN_ID,
        makerAmount=str(case["maker_amount"]),
        takerAmount=str(case["taker_amount"]),
        side=case["side_int"],
        feeRateBps=str(case["fee_bps"]),
        nonce="0",
        signer=ADDR,
        expiration="0",
        signatureType=case["sig_type"],
    )
    signed = builder.build_signed_order(data)
    order = signed.order
    digest = builder.build_order_signature.__self__  # noqa: just to assert builder exists
    # Recompute the digest exactly like the builder does when signing:
    from eth_utils import keccak
    struct_bytes = order.signable_bytes(builder._create_order_domain()) \
        if hasattr(builder, "_create_order_domain") else None
    if struct_bytes is None:
        # fallback across py_order_utils versions
        from poly_eip712_structs import make_domain
        domain = make_domain(name="Polymarket CTF Exchange", version="1",
                             chainId=137, verifyingContract=exchange)
        struct_bytes = order.signable_bytes(domain)
    return "0x" + keccak(struct_bytes).hex(), signed.signature


def rust_side(case):
    out = subprocess.run(
        [BIN, "debug-sign",
         "--salt", str(SALT),
         "--token-id", TOKEN_ID,
         "--maker", FUNDER,
         "--maker-amount", str(case["maker_amount"]),
         "--taker-amount", str(case["taker_amount"]),
         "--fee-bps", str(case["fee_bps"]),
         "--side", case["side"],
         "--sig-type", str(case["sig_type"]),
         "--auth-timestamp", str(AUTH_TS)]
        + (["--neg-risk"] if case["neg_risk"] else []),
        capture_output=True, text=True,
        env={"POLY_PRIVATE_KEY": PK, "PATH": "/usr/bin:/bin"},
    )
    if out.returncode != 0:
        raise SystemExit(f"rust debug-sign failed: {out.stderr}")
    return json.loads(out.stdout.strip().splitlines()[-1])


def main():
    failures = 0
    for i, case in enumerate(CASES):
        py_digest, py_sig = python_side(case)
        rust = rust_side(case)
        ok_digest = py_digest.lower() == rust["order_digest"].lower()
        ok_sig = py_sig.lower() == rust["order_signature"].lower()
        status = "OK " if (ok_digest and ok_sig) else "FAIL"
        print(f"[{status}] case {i} ({case['side']}, sig_type={case['sig_type']}, "
              f"neg_risk={case['neg_risk']})")
        if not ok_digest:
            failures += 1
            print(f"    py digest   {py_digest}\n    rust digest {rust['order_digest']}")
        if not ok_sig:
            failures += 1
            print(f"    py sig   {py_sig}\n    rust sig {rust['order_signature']}")

    # ClobAuth L1 signature
    clob_signer = ClobSigner(PK, 137)
    py_auth_sig = sign_clob_auth_message(clob_signer, AUTH_TS, 0)
    rust = rust_side(CASES[0])
    ok = py_auth_sig.lower() == rust["clob_auth_signature"].lower()
    print(f"[{'OK ' if ok else 'FAIL'}] ClobAuth L1 signature (ts={AUTH_TS})")
    if not ok:
        failures += 1
        print(f"    py   {py_auth_sig}\n    rust {rust['clob_auth_signature']}")

    if failures:
        raise SystemExit(f"{failures} mismatches")
    print("All signatures match py-clob-client.")


if __name__ == "__main__":
    main()
