import { createHash, timingSafeEqual } from 'node:crypto'
import { calculateJwkThumbprint, decodeProtectedHeader, errors, importJWK, jwtVerify, type JWK } from 'jose'
import { AppError, type DeviceProofVerifier, type VerifiedDeviceProof } from '@techspar/core'
class InvalidDeviceProof extends Error {}

/** RFC 9449 proof validation; database nonce/replay and live grant checks are separate and mandatory. */
export class JoseDeviceProofVerifier implements DeviceProofVerifier {
  constructor(private readonly now: () => number = Date.now) {}
  async verify(proof: string, input: { method: string; url: string; accessToken?: string }): Promise<VerifiedDeviceProof> {
    if (!proof || proof.length > 4096) throw new AppError('Invalid DPoP proof', 401, 'invalid_dpop_proof')
    try {
      const header = decodeProtectedHeader(proof), jwk = header.jwk as JWK | undefined
      if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256' || !jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.d ||
        typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) || !/^[A-Za-z0-9_-]{43}$/.test(jwk.y))
        throw new InvalidDeviceProof('DPoP requires an embedded public ES256 key')
      const key = await importJWK(jwk, 'ES256')
      const { payload } = await jwtVerify(proof, key, { algorithms: ['ES256'], typ: 'dpop+jwt',
        requiredClaims: ['jti', 'iat', 'htu', 'htm', ...(input.accessToken ? ['ath'] : [])],
        maxTokenAge: 120, clockTolerance: 120, currentDate: new Date(this.now()) })
      if (typeof payload.jti !== 'string' || !payload.jti || payload.jti.length > 200 || !Number.isSafeInteger(payload.iat) ||
        typeof payload.htu !== 'string' || payload.htm !== input.method.toUpperCase()) throw new InvalidDeviceProof('Invalid DPoP claims')
      let actual: URL
      try { actual = new URL(payload.htu) } catch { throw new InvalidDeviceProof('Invalid DPoP target URL') }
      const expected = new URL(input.url)
      if (actual.search || actual.hash || actual.username || actual.password || actual.protocol !== 'https:' ||
        actual.origin !== expected.origin || actual.pathname !== expected.pathname) throw new InvalidDeviceProof('DPoP target does not match the fixed HTTPS endpoint')
      if (input.accessToken) {
        const hash = createHash('sha256').update(input.accessToken).digest('base64url')
        if (typeof payload.ath !== 'string' || payload.ath.length !== hash.length ||
          !timingSafeEqual(Buffer.from(hash), Buffer.from(payload.ath))) throw new InvalidDeviceProof('DPoP access token hash mismatch')
      }
      if (payload.nonce !== undefined && (typeof payload.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(payload.nonce))) throw new InvalidDeviceProof('Invalid DPoP nonce')
      return { keyThumbprint: await calculateJwkThumbprint(jwk, 'sha256'), jti: payload.jti, issuedAt: payload.iat!, nonce: payload.nonce as string | undefined }
    } catch (error) {
      // Verification failures explicitly deny access; no alternate token/authentication path is tried.
      if (error instanceof InvalidDeviceProof || error instanceof errors.JOSEError ||
        (error instanceof DOMException && (error.name === 'DataError' || error.name === 'OperationError')))
        throw new AppError('DPoP proof verification failed', 401, 'invalid_dpop_proof')
      throw error
    }
  }
}
