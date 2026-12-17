/* The firmware's own main.c, compiled for the host: a request goes in as the JSON line the daemon would send, and
 * what is checked is the page on the trusted display, the reply, and the signature after a touch. The parsers and
 * the policy have their own tests; this one is about the path between them. */
#include "pico_host/pico_host.h"
#include "harness.h"
#include "msgbuild.h"
#include "ripemd160.h"

#define main firmware_main
#include "../src/main.c"
#undef main

static uint32_t g_rng_n;
void rng_init(void) {}
void rng_fill(uint8_t *out, size_t len) { size_t i; for (i = 0; i < len; i++) out[i] = (uint8_t)(g_rng_n++ * 37u + 11u); }

static uint8_t OWNER[32], BTC33[33];
static char OWNER58[64];
static const uint8_t CODE[SIGNER_PIN_LEN] = {1, 2, 3, 4, 5, 6, 7, 8};

/* A set-up, unlocked controller, without walking through the words and the rhythms. */
static void boot(void)
{
    uint8_t priv[32], pub[64];
    consent_persist_t p;
    memset(host_flash, 0xff, sizeof host_flash);
    memset(&g_data, 0, sizeof g_data);
    memset(&p, 0, sizeof p);
    display_hw_init();
    storage_init(&g_storage, &g_flash_ops);
    storage_inh_init(&g_inh_storage, &g_inh_flash_ops);
    p.initialized = true; p.pin_set = true; p.daily_limit = 100000000000ull; p.daily_limit_sats = 100000000ull;
    u256_from_u64(&p.daily_limit_wei, 5000000000000000000ull);
    consent_init(&g_consent, &p, host_ms);
    g_consent.locked = false;
    CHECK_EQ(signer_init(), 0);
    g_signer_ok = true;
    memset(priv, 0x11, 32);
    CHECK_EQ(signer_import(0, priv, OWNER), 0);
    memcpy(g_data.pubkey[0], OWNER, 32);
    memset(priv, 0x22, 32);
    CHECK_EQ(signer_import_secp256k1(0, SIGNER_CHAIN_EVM, priv, pub), 0);
    memset(priv, 0x33, 32);
    CHECK_EQ(signer_import_secp256k1(0, SIGNER_CHAIN_BTC, priv, pub), 0);
    secp256k1_compress(pub, BTC33);
    refresh_addresses(0);
    CHECK_EQ(signer_pin_set(CODE), 0);
    CHECK_EQ(signer_pin_verify(CODE), 0);
    pubkey_to_b58(OWNER, OWNER58, sizeof OWNER58);
    consent_set_time(&g_consent, 1790000000ull, host_ms);
    host_usb_len = 0; host_usb[0] = 0;
}

static bool on_screen(const char *text)
{
    uint8_t i, j;
    for (i = 0; i < g_doc.n_pages; i++)
        for (j = 0; j < g_doc.p[i].n_lines; j++)
            if (strstr(g_doc.p[i].l[j].text, text)) return true;
    return false;
}

static void send_sign(const char *kind, const uint8_t *bytes, size_t len, const char *claims)
{
    static char b64[8192], line[16384];
    CHECK(base64_encode(bytes, len, b64, sizeof b64) > 0);
    snprintf(line, sizeof line, "{\"t\":\"sign\",\"id\":\"q1\",\"kind\":\"%s\",\"bytes\":\"%s\",\"claims\":%s}", kind, b64, claims);
    host_usb_len = 0; host_usb[0] = 0;
    handle_line(line);
}

/* Walks to the last page and touches there. */
static void approve(void)
{
    int i;
    for (i = 0; i < TUI_MAX_PAGES + 1 && consent_pending_need(&g_consent) != CONSENT_NEED_NONE; i++) {
        host_ms += 1000;
        handle_touch(consent_pending_need(&g_consent) == CONSENT_NEED_LONG_TOUCH, host_ms);
    }
}

/* base64 value of "key":"..." in the last reply */
static size_t reply_b64(const char *key, uint8_t *out, size_t cap)
{
    char pat[32];
    const char *p, *e;
    int n;
    snprintf(pat, sizeof pat, "\"%s\":\"", key);
    p = strstr(host_usb, "\"t\":\"signed\"");
    if (!p || !(p = strstr(p, pat))) return 0;
    p += strlen(pat);
    if (!(e = strchr(p, '"'))) return 0;
    n = base64_decode(p, (size_t)(e - p), out, cap);
    return n < 0 ? 0 : (size_t)n;
}

static void test_solana_send(void)
{
    mb_t m;
    uint8_t keys[6][32], d[64], dt[64], as[2] = {0, 2}, at[4] = {1, 3, 4, 0}, sig[64];
    char claims[1024], dest58[64], mint58[64], ata58[64], sh[40];
    boot();
    /* SOL to one address and a token to another, in one message */
    memcpy(keys[0], OWNER, 32); fill_key(keys[1], 0x41); fill_key(keys[2], 0x42);
    fill_key(keys[3], 0x43); fill_key(keys[4], 0x44); memcpy(keys[5], SOLMSG_TOKEN_PROGRAM, 32);
    {
        uint8_t k7[7][32];
        memcpy(k7, keys, sizeof keys); memcpy(k7[6], SOLMSG_SYSTEM_PROGRAM, 32);
        mb_begin(&m, -1, 1, 0, 2, k7, 7);
    }
    mb_n_ix(&m, 2);
    mb_ix(&m, 6, as, 2, d, ix_sys_transfer(d, 1500000000ull));
    mb_ix(&m, 5, at, 4, dt, ix_tok_transfer_checked(dt, 2500000, 6));
    pubkey_to_b58(keys[2], dest58, sizeof dest58); pubkey_to_b58(keys[3], mint58, sizeof mint58); pubkey_to_b58(keys[4], ata58, sizeof ata58);
    snprintf(claims, sizeof claims,
             "{\"lamports_out\":\"1500000000\",\"fee_lamports\":\"5000\",\"dest\":\"%s\",\"token_out\":[{\"mint\":\"%s\",\"amount\":\"2500000\",\"dest\":\"%s\"}],"
             "\"programs\":[\"11111111111111111111111111111111\",\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\"],\"dangerous\":[]}", dest58, mint58, ata58);
    send_sign("tx", m.buf, m.len, claims);
    CHECK(strstr(host_usb, "\"t\":\"pending\"") != NULL);
    /* the amounts and the addresses on the display are the ones in the bytes */
    CHECK(on_screen("1.5 SOL"));
    CHECK(!on_screen("no SOL leaves"));
    tui_short_b58(keys[2], sh, sizeof sh); CHECK(on_screen(sh));
    CHECK(on_screen("token 2500000 units"));
    tui_short_b58(keys[3], sh, sizeof sh); CHECK(on_screen(sh));
    tui_short_b58(keys[4], sh, sizeof sh); CHECK(on_screen(sh));
    /* so is what the host is told */
    CHECK(strstr(host_usb, "1500000000") != NULL);
    CHECK(strstr(host_usb, dest58) != NULL);
    approve();
    CHECK_EQ(reply_b64("sig", sig, sizeof sig), 64);
    CHECK(ed25519_verify(sig, m.buf, m.len, OWNER));
    CHECK(!g_pending_sign.valid);
    { static const uint8_t zero[sizeof g_scratch]; CHECK_MEM(&g_scratch, zero, sizeof g_scratch); } /* nothing left behind */
}

static void test_evm_send(void)
{
    /* eip-1559: 0x02 || rlp([8453, 7, 1e6, 2e9, 21000, 0x42..42, 0.25 ETH, "", []]) */
    static const uint8_t body[] = {0x82, 0x21, 0x05, 0x07, 0x83, 0x0f, 0x42, 0x40, 0x84, 0x77, 0x35, 0x94, 0x00, 0x82, 0x52, 0x08, 0x94,
                                   0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42,
                                   0x88, 0x03, 0x78, 0x2d, 0xac, 0xe9, 0xd9, 0x00, 0x00, 0x80, 0xc0};
    uint8_t tx[2 + sizeof body], sig[65];
    boot();
    tx[0] = 0x02; tx[1] = (uint8_t)(0xc0 + sizeof body);
    memcpy(tx + 2, body, sizeof body);
    send_sign("evm_tx", tx, sizeof tx,
              "{\"chain_id\":8453,\"to\":\"0x4242424242424242424242424242424242424242\",\"value_wei\":\"250000000000000000\",\"max_fee_wei\":\"42000000000000\",\"token_out\":[],\"dangerous\":[]}");
    CHECK(strstr(host_usb, "\"t\":\"pending\"") != NULL);
    CHECK(on_screen("0.25"));
    CHECK(on_screen("0x4242"));
    CHECK(on_screen("chainId 8453"));
    CHECK(on_screen("nonce 7"));
    approve();
    CHECK_EQ(reply_b64("sig", sig, sizeof sig), 65);
}

/* a PSBT as a site builds it: the coin, no bip32 derivation, and a swap memo next to the payment */
static size_t build_psbt(uint8_t *o, const char *memo)
{
    static const uint8_t head[] = {0x70, 0x73, 0x62, 0x74, 0xff, 0x01, 0x00};
    uint8_t tx[256], spk[22], pkh[20];
    size_t t = 0, n = 0, ml = strlen(memo);
    hash160(BTC33, 33, pkh);
    btc_p2wpkh_script(pkh, spk);
    wr_le32(tx, 2); t = 4;
    tx[t++] = 1; memset(tx + t, 0xab, 32); t += 32; wr_le32(tx + t, 0); t += 4; tx[t++] = 0; wr_le32(tx + t, 0xfffffffdu); t += 4;
    tx[t++] = 3;
    wr_le64(tx + t, 150000); t += 8; tx[t++] = 22; tx[t++] = 0x00; tx[t++] = 0x14; memset(tx + t, 0x42, 20); t += 20;
    wr_le64(tx + t, 48000); t += 8; tx[t++] = 22; memcpy(tx + t, spk, 22); t += 22;
    wr_le64(tx + t, 0); t += 8;
    if (ml > 75) { tx[t++] = (uint8_t)(ml + 3); tx[t++] = 0x6a; tx[t++] = 0x4c; } else { tx[t++] = (uint8_t)(ml + 2); tx[t++] = 0x6a; }
    tx[t++] = (uint8_t)ml; memcpy(tx + t, memo, ml); t += ml;
    wr_le32(tx + t, 0); t += 4;
    memcpy(o, head, sizeof head); n = sizeof head;
    if (t >= 0xfd) { o[n++] = 0xfd; wr_le16(o + n, (uint16_t)t); n += 2; } else o[n++] = (uint8_t)t;
    memcpy(o + n, tx, t); n += t;
    o[n++] = 0;
    o[n++] = 1; o[n++] = 0x01; o[n++] = 31; wr_le64(o + n, 200000); n += 8; o[n++] = 22; memcpy(o + n, spk, 22); n += 22;
    o[n++] = 0;
    o[n++] = 0; o[n++] = 0; o[n++] = 0;
    return n;
}

static void test_bitcoin_send(void)
{
    static uint8_t psbt[1024], back[2048];
    static const char *const MEMOS[2] = {
        "=:ETH.ETH:0x4242",
        "=:ETH.USDC:0x4242424242424242424242424242424242424242:123456789/10/1:abc:30/pad1",
    };
    uint8_t dest[22] = {0x00, 0x14};
    char addr[BTC_ADDR_MAX], claims[512];
    int k;
    memset(dest + 2, 0x42, 20);
    CHECK(btc_script_to_address(dest, 22, addr));
    CHECK_EQ(strlen(MEMOS[1]), 80);
    for (k = 0; k < 2; k++) {
        size_t n, got, i;
        bool found = false;
        boot();
        n = build_psbt(psbt, MEMOS[k]);
        snprintf(claims, sizeof claims, "{\"network\":\"mainnet\",\"sats_out\":\"150000\",\"fee_sats\":\"2000\",\"dest\":\"%s\",\"inputs\":1,\"dangerous\":[]}", addr);
        send_sign("btc_psbt", psbt, n, claims);
        CHECK(strstr(host_usb, "\"t\":\"pending\"") != NULL);
        CHECK(on_screen("0.0015 BTC"));
        CHECK(on_screen("change 0.00048 BTC"));
        CHECK(on_screen("memo:"));
        { char first[22]; memcpy(first, MEMOS[k], 16); first[16] = 0; CHECK(on_screen(first)); }
        CHECK(!on_screen("UNKNOWN OUTPUT"));
        approve();
        got = reply_b64("psbt", back, sizeof back);
        CHECK(got > n);
        for (i = 0; i + 35 < got; i++) if (back[i] == 34 && back[i + 1] == 0x02 && memcmp(back + i + 2, BTC33, 33) == 0) found = true;
        CHECK(found); /* a partial signature filed under our key */
    }
}

static void test_message_and_denials(void)
{
    static const uint8_t msg[] = "example.org asks you to sign in";
    uint8_t sig[64];
    boot();
    send_sign("msg", msg, sizeof msg - 1, "{}");
    CHECK(on_screen("example.org"));
    approve();
    CHECK_EQ(reply_b64("sig", sig, sizeof sig), 64);
    CHECK(ed25519_verify(sig, msg, sizeof msg - 1, OWNER));
    /* a second request while one waits is refused and changes neither the screen nor the bytes */
    {
        static const uint8_t other[] = "something else";
        send_sign("msg", msg, sizeof msg - 1, "{}");
        send_sign("msg", other, sizeof other - 1, "{}");
        CHECK(strstr(host_usb, "\"busy\"") != NULL);
        CHECK(on_screen("example.org")); CHECK(!on_screen("something else"));
        approve();
        CHECK_EQ(reply_b64("sig", sig, sizeof sig), 64);
        CHECK(ed25519_verify(sig, msg, sizeof msg - 1, OWNER));
    }
}

int main(void)
{
    RUN(test_solana_send);
    RUN(test_evm_send);
    RUN(test_bitcoin_send);
    RUN(test_message_and_denials);
    TEST_END();
}
