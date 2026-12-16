import { connectDevBridge } from '../../../tools/dev-bridge/src/client'

window.novelive = connectDevBridge({
	wsUrl: 'ws://127.0.0.1:8833',
	httpUrl: 'http://127.0.0.1:5333',
}).api
