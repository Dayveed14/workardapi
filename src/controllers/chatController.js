import asyncHandler from '../utils/asyncHandler.js';
import * as chatService from '../services/chatService.js';

const q = (req) => req.validatedQuery || {};

export const ticket = asyncHandler(async (req, res) => res.json(chatService.ticket(req.auth)));
export const conversations = asyncHandler(async (req, res) => res.json(await chatService.listConversations(req.auth)));
export const unread = asyncHandler(async (req, res) => res.json(await chatService.unread(req.auth)));
export const people = asyncHandler(async (req, res) => res.json(await chatService.people(req.auth)));
export const browse = asyncHandler(async (req, res) => res.json(await chatService.browseChannels(req.auth)));
export const search = asyncHandler(async (req, res) => res.json(await chatService.search(req.auth, q(req).q)));

export const openDm = asyncHandler(async (req, res) => res.json(await chatService.openDm(req.auth, req.body)));
export const createChannel = asyncHandler(async (req, res) => res.status(201).json(await chatService.createChannel(req.auth, req.body)));
export const get = asyncHandler(async (req, res) => res.json(await chatService.getConversation(req.auth, req.params.id)));
export const update = asyncHandler(async (req, res) => res.json(await chatService.updateChannel(req.auth, req.params.id, req.body)));
export const join = asyncHandler(async (req, res) => res.json(await chatService.joinChannel(req.auth, req.params.id)));
export const leave = asyncHandler(async (req, res) => res.json(await chatService.leaveChannel(req.auth, req.params.id)));
export const addPeople = asyncHandler(async (req, res) => res.json(await chatService.addPeople(req.auth, req.params.id, req.body)));
export const removePerson = asyncHandler(async (req, res) => res.json(await chatService.removePerson(req.auth, req.params.id, req.params.userId)));
export const setAdmin = asyncHandler(async (req, res) => res.json(await chatService.setChannelAdmin(req.auth, req.params.id, req.params.userId, req.body.isAdmin)));
export const archive = asyncHandler(async (req, res) => res.json(await chatService.archiveChannel(req.auth, req.params.id)));
export const mute = asyncHandler(async (req, res) => res.json(await chatService.setMuted(req.auth, req.params.id, req.body.muted)));

export const messages = asyncHandler(async (req, res) => res.json(await chatService.listMessages(req.auth, req.params.id, q(req))));
export const pinned = asyncHandler(async (req, res) => res.json(await chatService.pinnedMessages(req.auth, req.params.id)));
export const send = asyncHandler(async (req, res) => res.status(201).json(await chatService.send(req.auth, req.params.id, req.body, req.files || [])));
export const read = asyncHandler(async (req, res) => res.json(await chatService.markRead(req.auth, req.params.id, req.body)));
export const huddle = asyncHandler(async (req, res) => res.status(201).json(await chatService.huddle(req.auth, req.params.id)));

export const edit = asyncHandler(async (req, res) => res.json(await chatService.edit(req.auth, req.params.id, req.body)));
export const remove = asyncHandler(async (req, res) => res.json(await chatService.remove(req.auth, req.params.id)));
export const react = asyncHandler(async (req, res) => res.json(await chatService.react(req.auth, req.params.id, req.body)));
export const pin = asyncHandler(async (req, res) => res.json(await chatService.pin(req.auth, req.params.id, req.body.on)));
