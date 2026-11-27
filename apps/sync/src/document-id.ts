import { isDocumentId } from '@collab/editor-schema'

export { isDocumentId }

export class InvalidDocumentIdError extends Error {
  constructor() {
    super('invalid document id')
    this.name = 'InvalidDocumentIdError'
  }
}

export function assertDocumentId(value: string): void {
  if (!isDocumentId(value)) throw new InvalidDocumentIdError()
}
