"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const identity = require("./native-owner-identity.cjs");

function testSealer(key = Buffer.alloc(32, 9)) {
  return {
    seal(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    unseal(blob) {
      const data = Buffer.from(blob);
      const iv = data.subarray(0, 12);
      const tag = data.subarray(12, 28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    },
  };
}
function tempDir() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-owner-identity-")));
}

test("canonical bytes and signatures match Rust CDOID1 vectors", () => {
  const seed = Buffer.alloc(32, 7);
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]).toString("hex");
  const restored = identity.restoreKey(pkcs8);
  assert.equal(restored.rawPublic.toString("hex"), "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c");
  const principal = {
    profile: Buffer.alloc(32, 1),
    channel: Buffer.alloc(32, 2),
    actor: 10,
    tenant: 81,
    provider: 7,
    epoch: 4,
    issued: 1000,
    expires: 1080,
  };
  const pcan = identity.canonicalPrincipal(principal);
  assert.equal(
    pcan.toString("hex"),
    "43686174436f6465723a6e61746976652d6f776e65723a7072696e636970616c3a76310001010101010101010101010101010101010101010101010101010101010101010202020202020202020202020202020202020202020202020202020202020202000000000000000a00000000000000510000000000000007000000000000000400000000000003e80000000000000438"
  );
  assert.equal(
    identity.sign(restored.privateKey, pcan).toString("hex"),
    "4a0aecbd635bdd311ab336bea46bc04fb695b44efca09cfd17136dbcdd71460b3b4d26f519c2d61f49ce0d26637174406f930c95bac01c5e43b9b0b782f6fd00"
  );
  const revocation = { profile: Buffer.alloc(32, 1), actor: 10, tenant: 81, epoch: 5 };
  const rcan = identity.canonicalRevocation(revocation);
  assert.equal(
    rcan.toString("hex"),
    "43686174436f6465723a6e61746976652d6f776e65723a7265766f6b653a7631000101010101010101010101010101010101010101010101010101010101010101000000000000000a00000000000000510000000000000005"
  );
  assert.equal(
    identity.sign(restored.privateKey, rcan).toString("hex"),
    "0856ea0048b86a83d35f6f19027bf8b89152c9e964ddfa7a76b814e781656fc04ee0319550becce636f1466779900861ea26b51a4a391b089abbb72221788308"
  );
  const consent = {
    principal,
    record: 9,
    operation: 2,
    request: Buffer.alloc(32, 3),
    nonce: Buffer.from("00112233445566778899aabbccddeeff", "hex"),
    issued: 1003,
    expires: 1012,
  };
  const ccan = identity.canonicalConsent(consent);
  assert.equal(
    ccan.toString("hex"),
    "43686174436f6465723a6e61746976652d6f776e65723a616374696f6e3a7631000dc05bf7a87432b04818bac0f45912a2b5a718213d7f925014eaf9c60a6f922e020000000000000009030303030303030303030303030303030303030303030303030303030303030300112233445566778899aabbccddeeff00000000000003eb00000000000003f4"
  );
  assert.equal(
    identity.sign(restored.privateKey, ccan).toString("hex"),
    "f9229d30b2bc5f6f910b95fe3ce704ad3ae2c99f5c37006945739c777d53c1b502f515f46a61ee2ee0e8448968af57e0d7d00272a788c776c2bb72a99bc14009"
  );
  assert.equal(identity.verify(restored.rawPublic, pcan, identity.sign(restored.privateKey, pcan)), true);
  const metadata = identity.displayMetadataDigest({ label: "新名称", priority: 2 });
  assert.equal(
    metadata.toString("hex"),
    identity.digestBinding(Buffer.from('{"label":"新名称","priority":2}', "utf8")).toString("hex")
  );
  const keyEdit = identity.keyDisplayEditDigest({
    provider_id: 7,
    credential_id: 9,
    display_version: "a".repeat(64),
    label: "x",
    priority: null,
  });
  assert.equal(
    keyEdit.toString("hex"),
    identity.digestBinding(Buffer.from(
      '{"contract":"native-key-display-edit-v1","provider_id":7,"credential_id":9,"display_version":"' +
      "a".repeat(64) + '","label":"x","priority":null}',
      "utf8"
    )).toString("hex")
  );
  assert.equal(
    identity.createCredentialDigest({
      provider_id: 7,
      label: "k",
      priority: 1,
      secret: Buffer.from("sk-test-12345678"),
    }).length,
    32
  );
});

test("no sealer and no approved identity source are explicit refusals", async () => {
  const dir = tempDir();
  try {
    assert.throws(
      () => identity.createOwnerIdentity({ stateDir: dir, sealer: null }),
      (error) => error.status === 503 && error.code === "missing_sealer"
    );
    const host = identity.createOwnerIdentity({ stateDir: dir, sealer: testSealer() });
    assert.equal(host.status().code, "identity_source_unavailable");
    assert.equal(host.status().authenticated, false);
    await assert.rejects(
      host.signIn({ source: "self_reported", actor: 1, tenant: 1, role: "owner" }),
      (error) => error.status === 503 && error.code === "identity_source_unavailable"
    );
    host.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("identity source rejects spoofed/unattested input and binds/revokes with CDOID1 frames", async () => {
  const dir = tempDir();
  const token = "ab".repeat(32);
  let clock = 1000;
  const observed = [];
  const verifier = async (evidence) => {
    if (evidence && evidence.mode === "member") {
      return { verified: true, issuer: "synthetic-test-only", source: "oidc_dev", actor: 11, tenant: 81, role: "member" };
    }
    if (evidence && evidence.mode === "unattested") {
      return { verified: false, issuer: "synthetic-test-only", actor: 10, tenant: 81, role: "owner" };
    }
    return { verified: true, issuer: "synthetic-test-only", source: "oidc_dev", actor: 10, tenant: 81, role: "owner", label: "测试所有者" };
  };
  try {
    const host = identity.createOwnerIdentity({
      stateDir: dir,
      sealer: testSealer(),
      verifyProductIdentity: verifier,
      desktopToken: token,
      now: () => clock,
    });
    assert.equal(host.status().code, "unauthenticated");
    await assert.rejects(
      host.signIn({ source: "desktop_token" }),
      (error) => error.status === 403 && error.code === "spoofed_identity"
    );
    await assert.rejects(
      host.signIn({ source: "community_token" }),
      (error) => error.status === 403 && error.code === "spoofed_identity"
    );
    await assert.rejects(
      host.signIn({ mode: "unattested" }),
      (error) => error.status === 401 && error.code === "unattested_identity"
    );
    const roots = host.bindChannel("02".repeat(32));
    assert.equal(roots.profile.length, 64);
    assert.equal(roots.identity_pub.length, 64);
    assert.equal(roots.ui_confirm_pub.length, 64);
    assert.notEqual(roots.identity_pub, roots.ui_confirm_pub);
    const member = await host.signIn({ mode: "member" });
    assert.equal(member.authenticated, true);
    assert.equal(member.authorized, false);
    assert.equal(member.code, "forbidden_role");
    assert.throws(() => host.issuePrincipal({ provider: 7 }), (error) => error.status === 403);
    await host.signIn({ mode: "owner" });
    assert.equal(host.status().authorized, true);
    assert.equal(host.status().actor, 10);
    assert.equal(host.status().tenant, 81);
    assert.equal(host.status().epoch, 1);

    assert.throws(() => host.bindChannel("00".repeat(32)), (error) => error.status === 422);
    assert.throws(() => host.bindChannel(token), (error) => error.status === 403);
    const bindFrame = JSON.parse(host.makeBindFrame());
    assert.deepEqual(Object.keys(bindFrame), ["v", "type", "profile", "channel", "identity_pub", "ui_confirm_pub"]);
    assert.equal(bindFrame.v, 1);
    assert.equal(bindFrame.type, "bind");
    assert.ok(Buffer.byteLength(host.makeBindFrame(), "utf8") <= identity.FRAME_LIMIT);

    const issued = host.issuePrincipal({ provider: 7, ttlSec: 120 });
    assert.equal(issued.principal.actor, 10);
    assert.equal(issued.principal.tenant, 81);
    assert.equal(issued.principal.provider, 7);
    assert.equal(issued.principal.epoch, 1);
    assert.equal(identity.canonicalPrincipal(issued.principal).length > 0, true);
    assert.equal(identity.verify(Buffer.from(roots.identity_pub, "hex"), identity.canonicalPrincipal(issued.principal), issued.sig), true);

    const digest = identity.displayMetadataDigest({ label: "改名", priority: 3 });
    const confirmation = host.signConsent({
      principal: issued.principal,
      principalSig: issued.sig,
      record: 9,
      operation: identity.OPERATIONS.DISPLAY_METADATA,
      requestDigest: digest,
    });
    assert.equal(confirmation.consent.record, 9);
    assert.equal(confirmation.consent.operation, 2);
    assert.equal(confirmation.consent.issued, 1000);
    assert.equal(confirmation.consent.expires <= issued.principal.expires, true);
    assert.equal(identity.verify(Buffer.from(roots.ui_confirm_pub, "hex"), identity.canonicalConsent(confirmation.consent), confirmation.sig), true);
    const second = host.signConsent({
      principal: issued.principal,
      principalSig: issued.sig,
      record: 9,
      operation: identity.OPERATIONS.DISPLAY_METADATA,
      requestDigest: digest,
    });
    assert.notEqual(confirmation.consent.nonce.toString("hex"), second.consent.nonce.toString("hex"));
    assert.throws(
      () => host.signConsent({
        principal: { ...issued.principal, actor: 11 },
        principalSig: issued.sig,
        record: 9,
        operation: 2,
        requestDigest: digest,
      }),
      (error) => error.status === 403
    );
    clock = issued.principal.expires + 1;
    assert.throws(
      () => host.signConsent({
        principal: issued.principal,
        principalSig: issued.sig,
        record: 9,
        operation: 2,
        requestDigest: digest,
      }),
      (error) => error.status === 403 && error.code === "grant_expired"
    );
    const unsub = host.onRevoked((event) => observed.push(event.epoch));
    const revoked = host.signOutAndRevoke();
    assert.equal(revoked.epoch, 2);
    assert.equal(revoked.revocation.actor, 10);
    assert.equal(revoked.revocation.tenant, 81);
    assert.equal(revoked.revocation.epoch, 2);
    assert.equal(identity.verify(Buffer.from(roots.identity_pub, "hex"), identity.canonicalRevocation(revoked.revocation), revoked.signature), true);
    const revokeFrame = JSON.parse(revoked.frame);
    assert.deepEqual(Object.keys(revokeFrame), ["v", "type", "profile", "actor", "tenant", "epoch", "signature"]);
    assert.equal(revokeFrame.type, "revoke");
    assert.equal(revokeFrame.epoch, 2);
    assert.deepEqual(observed, [2]);
    unsub();
    assert.equal(host.status().code, "unauthenticated");
    assert.throws(() => host.issuePrincipal({ provider: 7 }), (error) => error.status === 401);
    host.dispose();
    const sealed = fs.readFileSync(path.join(dir, "owner-identity-seal.bin"));
    assert.equal(sealed.includes(Buffer.from("profileHex")), false);
    assert.equal(fs.existsSync(path.join(dir, "owner-epoch.json")), true);

    const reloaded = identity.createOwnerIdentity({
      stateDir: dir,
      sealer: testSealer(),
      verifyProductIdentity: verifier,
      desktopToken: token,
      now: () => clock,
    });
    assert.equal(reloaded.status().epoch, 2);
    assert.equal(reloaded.status().authenticated, false);
    const newSession = await reloaded.signIn({ mode: "owner" });
    assert.equal(newSession.epoch, 2);
    reloaded.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
