// Checks mesh.h against the Mesh Profile sample data and against web/smallrig.js.
// g++ -std=c++17 -I../src native.cpp -lcrypto && ./a.out
#include <openssl/aes.h>
#include <openssl/rand.h>
#include <cstdio>
#include "mesh.h"
namespace mesh {
void aes128(const uint8_t key[16], const uint8_t in[16], uint8_t out[16]) { AES_KEY k; AES_set_encrypt_key(key, 128, &k); AES_encrypt(in, out, &k); }
void randomBytes(uint8_t *o, size_t n) { RAND_bytes(o, (int)n); }
}
using namespace mesh;
static int bad = 0;
static void eq(const char *what, const std::string &got, const std::string &want) {
  bool ok = got == want; if (!ok) bad++;
  printf("%s %s %s%s\n", ok ? "ok  " : "FAIL", what, got.c_str(), ok ? "" : (" want " + want).c_str());
}
int main(int argc, char **argv) {
  auto k = k2(unhex("f7a2a44f8e8a8029064f173ddc1e2b00"), {0});
  eq("k2 nid", hex({k.nid}), "7f"); eq("k2 enc", hex(k.enc), "9f589181a0f50de73c8070c7a6d27f46"); eq("k2 priv", hex(k.priv), "4c715bd4a64b938f99b453351653124f");
  eq("k3", hex(k3(unhex("f7a2a44f8e8a8029064f173ddc1e2b00"))), "ff046958233db014");
  eq("k4", hex({k4(unhex("3216d1509884b533248541792b877f98"))}), "38");
  Net n; n.netKey = unhex("7dd7364cd842ad18c17c2b820c84c3d6"); n.appKey = unhex("63964771734fbd76e3b40519d1d94a48"); n.iv = 0x12345678; n.src = 0x1201; n.derive();
  eq("message 1 network pdu", hex(networkPdu(n, 1, 0, 0xfffd, unhex("034b50057e400000010000"), 1)), "68eca487516765b5e5bfdacbaf6cb7fb6bff871f035444ce83a670df");
  NetIn in; bool ok = decodeNetwork(n, unhex("68eca487516765b5e5bfdacbaf6cb7fb6bff871f035444ce83a670df"), in);
  eq("decode message 1", ok ? hex(in.transport) + " src " + hex(be16(in.src)) + " dst " + hex(be16(in.dst)) : "no", "034b50057e400000010000 src 1201 dst fffd");
  // Mesh sample message #6 (segmented access with device key): 2 network PDUs
  Net n6 = n; n6.src = 0x0003; n6.seq = 0x3129ab;
  Bytes dk = unhex("9d6dd0e96eb25dc19a40ed9914f8f03f");
  auto pdus = accessPdus(n6, 0x1201, unhex("0056341263964771734fbd76e3b40519d1d94a48"), &dk, 4);
  eq("message 6 seg 0", pdus.size() > 0 ? hex(pdus[0]) : "", "68cab5c5348a230afba8c63d4e686364979deaf4fd40961145939cda0e");
  eq("message 6 seg 1", pdus.size() > 1 ? hex(pdus[1]) : "", "681615b5dd4a846cae0c032bf0746f44f1b8cc8ce5edc57e55beed49c0");
  // Mesh Profile sample data 8.4.1 (node identity), and the private forms round-trip
  Net ni; ni.netKey = unhex("7dd7364cd842ad18c17c2b820c84c3d6"); ni.appKey = unhex("63964771734fbd76e3b40519d1d94a48"); ni.derive();
  eq("node identity", identityMatches(ni, unhex("00861765aefcc57b"), unhex("34ae608fbbc1f2c6"), 0x1201) ? "yes" : "no", "yes");
  { Bytes r = unhex("0102030405060708"), pad = unhex("000000000003");
    Bytes h = sub(aes(ni.identityKey, cat({pad, r, be16(0x1201)})), 8);
    eq("private node identity", identityMatches(ni, h, r, 0x1201, true) && !identityMatches(ni, h, r, 0x1201) ? "yes" : "no", "yes");
    Bytes hn = sub(aes(ni.identityKey, cat({ni.netId, r})), 8);
    eq("private network identity", privateNetMatches(ni, hn, r) ? "yes" : "no", "yes"); }
  // print a few values for the JS comparison
  Net j; j.netKey = unhex("00112233445566778899aabbccddeeff"); j.appKey = unhex("ffeeddccbbaa99887766554433221100"); j.iv = 0; j.src = 0x7e12; j.seq = 1000; j.derive();
  auto a = accessPdus(j, 0x0005, cat({PREFIXES[0], lqCct(4300, 45, 2)}), nullptr);
  printf("JS %s %s %s\n", hex(a[0]).c_str(), hex(j.netId).c_str(), hex(lqHsi(215, 100, 70)).c_str());
  return bad;
}
