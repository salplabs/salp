import publication from '../../../../publication.json'
export const APP_PUBLISHER = import.meta.env.VITE_SALP_PUBLISHER || publication.publisher
export const APP_CREATOR = publication.creator
export const APP_CONTACT = import.meta.env.VITE_SALP_CONTACT || publication.contact
export const WEB_APP_VERSION = import.meta.env.VITE_SALP_APP_VERSION || 'development'
