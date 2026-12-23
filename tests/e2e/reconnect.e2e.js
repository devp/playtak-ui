/**
 * Losing the connection without the socket closing, as when Wi-Fi drops. A fake
 * game server stands in for the real one so that it can go silent on cue.
 */

import {test, expect}from '@playwright/test';

// Silence is acted on after 8s
const RECONNECT = {timeout: 15000};
test.setTimeout(60000);

let errors;

// A server with one game in progress, which the guest joins as white.
class FakeServer{
	constructor(){
		this.moves = ['P A1', 'P E5'];
		this.connections = [];
		this.received = [];
		this.mute = false; // reply to nothing
		this.deaf = false; // and lose what is sent, too
		this.reconnectDelay = 0; // how long later connections take to be greeted
	}
	connect(ws){
		this.connections.push(ws);
		const send = (line) => ws.send(Buffer.from(line + '\n'));
		setTimeout(() => {
			send('Welcome!');
			send('Login or Register');
		}, this.connections.length > 1 ? this.reconnectDelay : 0);
		ws.onMessage((data) => {
			// a network failure affects the connection it happened to, not later ones
			const broken = ws === this.connections[0];
			const line = data.toString().trim();
			if(broken && this.deaf){return;}
			this.received.push(line);
			const move = /^Game#7 ([PM] .*)/.exec(line);
			if(move){this.moves.push(move[1]);}
			if(broken && this.mute){return;}
			if(line.startsWith('Login Guest')){
				send('Welcome Guest1!');
				send('Game Start 7 Guest1 vs Guest2 white 5 600 0 0 0 21 1 1 0 0 0 0 0');
				this.moves.forEach((m) => send('Game#7 ' + m));
				send('Game#7 Timems 600000 600000');
				send('Message Your game is resumed');
			}
			else if(!line.startsWith('ShoutRoom')){ // which gets no reply
				send('OK');
			}
		});
	}
	sent(line){
		return this.received.filter((l) => l === line).length;
	}
}

async function startGame(page){
	const server = new FakeServer();
	await page.route(/^https?:\/\/(?!localhost)/, (r) => r.abort());
	await page.routeWebSocket(/.*/, (ws) => server.connect(ws));
	await page.goto('/');
	await page.waitForLoadState('networkidle');
	await page.evaluate(() => window.server.guestlogin());
	await expectMoves(page, 2);
	return server;
}

function expectMoves(page, count){
	return expect.poll(() => page.evaluate(() => gameData.is_scratch ? null : gameData.move_count), RECONNECT).toBe(count);
}

function expectAlert(page, text){
	return expect(page.locator('#alert-text')).toContainText(text, RECONNECT);
}

async function playC3(page){
	const at = await page.evaluate(() => {
		const p = board.board_objects.find((s) => s.file === 2 && s.rank === 2).position.clone().project(camera);
		const r = canvas.getBoundingClientRect();
		return {x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height};
	});
	await page.mouse.click(at.x, at.y);
	await expectMoves(page, 3);
}

test.beforeEach(({page}) => {
	errors = [];
	page.on('pageerror', (e) => errors.push(e.stack || e.message));
});

test.afterEach(() => {
	expect(errors).toEqual([]);
});

test('a move lost with the connection is sent again after reconnecting', async({page}) => {
	const server = await startGame(page);
	server.deaf = true;
	await playC3(page);
	await expect.poll(() => server.connections.length, RECONNECT).toBe(2);
	await expect.poll(() => server.sent('Game#7 P C3'), RECONNECT).toBe(1);
	await expectMoves(page, 3);
	await expectAlert(page, 'it was sent again');
	expect(server.moves).toEqual(['P A1', 'P E5', 'P C3']);
	expect(await page.evaluate(() => checkIfMyMove())).toBe(false);

	// The old connection comes back to life with news of being replaced
	server.connections[0].send(Buffer.from('Message You\'ve logged in from another window. Disconnecting\n'));
	await page.waitForTimeout(500);
	expect(await page.evaluate(() => window.server.anotherlogin)).toBe(false);
	// and the new one is used for the opponent's next move
	server.connections[1].send(Buffer.from('Game#7 P D4\n'));
	await expectMoves(page, 4);
});

test('a slow reconnect is given time to finish', async({page}) => {
	const server = await startGame(page);
	server.deaf = true;
	server.reconnectDelay = 14000; // packet loss can stretch the handshake to 10s or more
	await playC3(page);
	await expectAlert(page, 'Your last move may not have been sent');
	await expectAlert(page, 'Still trying to reconnect');
	await expect.poll(() => server.sent('Game#7 P C3'), {timeout: 30000}).toBe(1);
	expect(server.connections.length).toBe(2);
});

test('a move the server did receive is not sent again', async({page}) => {
	const server = await startGame(page);
	server.mute = true;
	await playC3(page);
	await expect.poll(() => server.connections.length, RECONNECT).toBe(2);
	await expectMoves(page, 3);
	await expectAlert(page, 'Your game is resumed');
	await page.waitForTimeout(500);
	expect(server.sent('Game#7 P C3')).toBe(1);
});

test('a move that was taken back is not sent again', async({page}) => {
	const server = await startGame(page);
	await playC3(page);
	server.moves.pop();
	server.connections[0].send(Buffer.from('Game#7 Undo\n'));
	await expectMoves(page, 2);
	server.deaf = true;
	await page.evaluate(() => window.server.keepalive());
	await expect.poll(() => server.connections.length, RECONNECT).toBe(2);
	await expectMoves(page, 2);
	await page.waitForTimeout(500);
	expect(server.sent('Game#7 P C3')).toBe(1);
});

test('a guest is logged back in after the server closes the connection', async({page}) => {
	const server = await startGame(page);
	server.deaf = true;
	await playC3(page);
	server.connections[0].close();
	await expect.poll(() => server.sent('Game#7 P C3'), RECONNECT).toBe(1);
	await expectMoves(page, 3);
	expect(server.connections.length).toBe(2);
});

test('logging out stays logged out', async({page}) => {
	const server = await startGame(page);
	await page.evaluate(() => window.server.logout());
	await page.waitForTimeout(8000);
	expect(server.connections.length).toBe(1);
});

test('logging in from another window does not start a fight over the login', async({page}) => {
	const server = await startGame(page);
	server.connections[0].send(Buffer.from('Message You\'ve logged in from another window. Disconnecting\n'));
	await page.waitForTimeout(200);
	server.connections[0].close();
	await page.waitForTimeout(8000);
	expect(server.connections.length).toBe(1);
});

test('a command that gets no reply does not drop a working connection', async({page}) => {
	const server = await startGame(page);
	await page.evaluate(() => window.server.chat('room', 'nobody', 'hello'));
	await page.waitForTimeout(12000);
	expect(server.sent('ShoutRoom nobody hello')).toBe(1);
	expect(server.connections.length).toBe(1);
});
