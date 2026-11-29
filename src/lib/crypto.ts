import crypto from 'crypto'

function getKeyBuffer(): Buffer | null {
  const rawKey =
    process.env.ENCRYPTION_KEY ||
    (process.env.NODE_ENV !== 'production' ? 'postsynk_default_secret_key_32b!' : '')
  if (!rawKey) return null
  return crypto.createHash('sha256').update(rawKey).digest()
}

const IV_LENGTH = 16

export function encrypt(text: string) {
  const keyBuffer = getKeyBuffer()
  if (!keyBuffer) {
    throw new Error('ENCRYPTION_KEY 환경변수가 설정되지 않았습니다.')
  }
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-cbc', keyBuffer, iv)
  let encrypted = cipher.update(text)
  encrypted = Buffer.concat([encrypted, cipher.final()])
  return iv.toString('hex') + ':' + encrypted.toString('hex')
}

export function decrypt(text: string) {
  const keyBuffer = getKeyBuffer()
  if (!keyBuffer) {
    throw new Error('ENCRYPTION_KEY 환경변수가 설정되지 않았습니다.')
  }
  const textParts = text.split(':')
  const iv = Buffer.from(textParts.shift()!, 'hex')
  const encryptedText = Buffer.from(textParts.join(':'), 'hex')
  const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuffer, iv)
  let decrypted = decipher.update(encryptedText)
  decrypted = Buffer.concat([decrypted, decipher.final()])
  return decrypted.toString()
}

// 🛡️ 안전 암호화 (예외 발생 시 원본 보호 및 null 세이프)
export function safeEncrypt(text: string | null | undefined): string | null {
  if (!text) return null
  try {
    return encrypt(text)
  } catch (err) {
    console.warn('[Crypto] Encryption fallback to raw text:', err)
    return text
  }
}

// 🛡️ 안전 복호화 (이미 평문이거나 암호화 형식이 아닌 경우 원본 반환)
export function safeDecrypt(text: string | null | undefined): string {
  if (!text) return ''
  try {
    if (text.includes(':') && text.length > 32) {
      return decrypt(text)
    }
    return text
  } catch (err) {
    return text
  }
}

// 🔎 평문 없이 중복·쿨다운·상한 조회를 위한 정규화 이메일 SHA-256 해시
export function hashEmailForLookup(email: string): string {
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
}

// 🔑 원클릭 수신거부 등 추측 불가능한 보안 토큰 생성
export function generateSecureToken(byteLength: number = 32): string {
  return crypto.randomBytes(byteLength).toString('hex')
}
