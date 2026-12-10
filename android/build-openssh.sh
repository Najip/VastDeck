#!/usr/bin/env bash
# Builds the OpenSSH client (ssh and ssh-keygen) for Android arm64 with the NDK, for
# the VastDeck module. Android ships no ssh, so the module brings its own.
#
#   NDK=/path/to/android-ndk OUT=dir bash android/build-openssh.sh
#
# The client is built without OpenSSL and zlib, using OpenSSH's own crypto
# (ed25519 keys, curve25519 / ML-KEM key exchange, chacha20-poly1305 and AES-CTR),
# which is all VastDeck's own key and Vast's servers need. The source tarball is
# checked against a pinned SHA-256 (it is also signed by the OpenSSH release key).
set -euo pipefail

VER="10.6p2"
SHA256="9ae44872090cf2f06b3cf9ff147e7f16f309671340763ed2f99248398ae29d5b"
API=31   # Android 12: every GKI 5.10+ device runs Android 12 or newer
: "${NDK:?set NDK to the Android NDK folder}"
OUT="${OUT:-$PWD/out}"
WORK="${WORK:-$(mktemp -d)}"

TC="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin"
export CC="$TC/aarch64-linux-android${API}-clang" AR="$TC/llvm-ar" RANLIB="$TC/llvm-ranlib" STRIP="$TC/llvm-strip"

cd "$WORK"
if [ ! -f "openssh-$VER.tar.gz" ]; then
  curl -fsSL -o "openssh-$VER.tar.gz" "https://cdn.openbsd.org/pub/OpenBSD/OpenSSH/portable/openssh-$VER.tar.gz"
fi
echo "$SHA256  openssh-$VER.tar.gz" | sha256sum -c -
rm -rf "openssh-$VER"
tar xzf "openssh-$VER.tar.gz"
cd "openssh-$VER"

# Three small source fixes for Android's C library (bionic):
# 1. bionic has no crypt(); only the server's password check uses it.
sed -i 's/crypted = crypt(password, salt);/crypted = NULL; \/* no crypt() on Android; server only *\//' openbsd-compat/xcrypt.c
# 2. bionic's bzero is a macro only, so it cannot be taken by address.
sed -i 's/^static void (\* volatile ssh_bzero)(void \*, size_t) = bzero;/static void vd_bzero(void *p, size_t n) { memset(p, 0, n); }\nstatic void (* volatile ssh_bzero)(void *, size_t) = vd_bzero;/' openbsd-compat/explicit_bzero.c
grep -q vd_bzero openbsd-compat/explicit_bzero.c
# 3. bionic's own headers use __attribute__((__sentinel__(1))), which OpenSSH would
#    otherwise define away: declare it supported (-DHAVE_ATTRIBUTE__SENTINEL__).
# 4. bionic's resolver has none of the internals OpenSSH's DNS-record lookup is
#    written against. ssh only uses it for SSHFP records (VerifyHostKeyDNS, off by
#    default), so it is replaced by a lookup that always finds nothing.
cat > openbsd-compat/getrrsetbyname.c <<'STUB'
#include "includes.h"
#if !defined (HAVE_GETRRSETBYNAME) && !defined (HAVE_LDNS)
#include <stdlib.h>
#include "getrrsetbyname.h"
int
getrrsetbyname(const char *hostname, unsigned int rdclass, unsigned int rdtype,
    unsigned int flags, struct rrsetinfo **res)
{
	(void)hostname; (void)rdclass; (void)rdtype; (void)flags;
	*res = NULL;
	return ERRSET_FAIL;
}
void
freerrset(struct rrsetinfo *rrset)
{
	free(rrset);
}
#endif
STUB

./configure --host=aarch64-linux-android \
  --without-openssl --without-zlib --disable-pkcs11 --disable-security-key \
  --without-ldns --without-libedit --without-pam --without-selinux --without-shadow \
  --without-stackprotect --disable-etc-default-login --disable-lastlog \
  --disable-utmp --disable-utmpx --disable-wtmp --disable-wtmpx --disable-strip \
  "--with-cflags=-Dfd_mask=int -DHAVE_ATTRIBUTE__SENTINEL__=1" \
  ac_cv_func_bzero=yes ac_cv_func_endgrent=yes ac_cv_func_fmt_scaled=no \
  ac_cv_func_getlastlogxbyname=no ac_cv_func_readpassphrase=no ac_cv_func_strnvis=no \
  ac_cv_header_sys_un_h=yes ac_cv_lib_crypt_crypt=no ac_cv_search_getrrsetbyname=no >/dev/null

make -j"$(nproc)" ssh ssh-keygen >/dev/null
"$STRIP" ssh ssh-keygen
mkdir -p "$OUT"
cp ssh ssh-keygen "$OUT/"
echo "OpenSSH $VER for Android arm64:"
ls -la "$OUT/ssh" "$OUT/ssh-keygen"
