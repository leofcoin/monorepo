/** Types for the existing network-scoped local address book. No runtime change. */
export type Contact={name:string;address:string}
type ContactStorage=Pick<Storage,'getItem'|'setItem'>
export function addressBookStorageKey(network:string):string
export function listContacts(storage?:ContactStorage,network?:string):Contact[]
export function findContact(address:string,storage?:ContactStorage,network?:string):Contact|null
export function addContact(name:string,address:string,storage?:ContactStorage,network?:string):Promise<Contact[]>
export function renameContact(address:string,name:string,storage?:ContactStorage,network?:string):Contact[]
export function removeContact(address:string,storage?:ContactStorage,network?:string):Contact[]
