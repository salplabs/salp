import { H3, toNodeHandler } from 'h3/node'
import status from './api/agent/status.get'
import limits from './api/agent/limits.get'
import turn from './api/agent/turn.post'
import warm from './api/agent/warm.post'
import steer from './api/agent/steer.post'
import tool from './api/agent/tool.post'
import input from './api/agent/input.post'
import permission from './api/agent/permission.post'
import mcp from './api/agent/mcp.post'

const router = new H3()
router.get('/status', status)
router.get('/limits', limits)
router.post('/turn', turn)
router.post('/warm', warm)
router.post('/steer', steer)
router.post('/tool', tool)
router.post('/input', input)
router.post('/permission', permission)
router.post('/mcp', mcp)
export const agentListener = toNodeHandler(router)
