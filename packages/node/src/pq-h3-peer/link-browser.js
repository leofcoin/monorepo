import Client from '@netpeer/swarm/browser'
import {createPqSessionIdentity,createPqSessionProvider} from '@netpeer/swarm/browser/pq-session'
import {openH3PeerLinkWith} from './link.js'
export const openH3PeerLink=options=>openH3PeerLinkWith(options,Client,createPqSessionIdentity,createPqSessionProvider)
