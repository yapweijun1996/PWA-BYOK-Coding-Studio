// Paths that are never sent to a model, exported, or copied into a preview. Segment-based so nested matches are covered.
const PROTECTED_SEGMENT = /^(?:\.(?:env(?:\.|$)|envrc?$|git$|ssh$|aws$|gnupg$|npmrc$|netrc$|pypirc$|vault-token$|docker$|kube$|git-credentials$)|secrets?(?:\.|$)|credentials?(?:\.|$)|service[-_]?account(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|keys?\.(?:json|ya?ml|txt|env)$)|\.(?:pem|key|pfx|p12|p8|jks|keystore|kdbx?)$/i;

export function protectedPath(path: string): boolean {
  return path.split('/').some((segment) => PROTECTED_SEGMENT.test(segment));
}

export function agentPathAllowed(path: string): boolean {
  return !protectedPath(path);
}
