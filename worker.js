import { DurableObject } from "cloudflare:workers";

const DEV_PASSKEY = "poop";
const DEV_PERMISSION_PASSKEY = "poke1111";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders("https://afterhours-chat.pages.dev") });
    }

    // ROOM LIST
    if (url.pathname === "/api/rooms") {
      const lobby = env.CHAT_ROOM.get(
        env.CHAT_ROOM.idFromName("__ROOM_LOBBY__")
      );

      return withCors(await lobby.fetch(
        new Request("https://internal/api/rooms", {
          method: request.method,
          body:
            request.method === "POST"
              ? await request.text()
              : undefined,
          headers: request.headers
        })
      ), request);
    }

    // LIVE ROOM ACTIVITY COUNTS
    if (url.pathname === "/api/room-activity" && request.method === "GET") {
      const lobby = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("__ROOM_LOBBY__"));
      const roomsResponse = await lobby.fetch(new Request("https://internal/api/rooms"));
      const roomsData = await roomsResponse.json();
      const roomList = Array.isArray(roomsData.rooms) ? roomsData.rooms : [];
      const entries = await Promise.all(roomList.map(async roomInfo => {
        try {
          const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomInfo.code));
          const response = await room.fetch(new Request("https://internal/room/activity"));
          const data = await response.json();
          return [roomInfo.code, Number(data.count || 0)];
        } catch { return [roomInfo.code, 0]; }
      }));
      return withCors(json({ counts: Object.fromEntries(entries) }), request);
    }

    // DEVELOPER LOGIN
    if (
      url.pathname === "/api/dev/login" &&
      request.method === "POST"
    ) {
      let body;

      try {
        body = await request.json();
      } catch {
        return withCors(json({ error: "Invalid request." }, 400), request);
      }

      if (body.passkey !== DEV_PASSKEY) {
        return withCors(json({ error: "Invalid passkey." }, 401), request);
      }

      const token = btoa(
        JSON.stringify({
          dev: true,
          secret: DEV_PASSKEY,
          time: Date.now()
        })
      );

      return withCors(json({ token }), request);
    }

    // DEVELOPER USERS
    if (url.pathname === "/api/dev/users") {
      const roomCode = cleanRoomCode(url.searchParams.get("room")) || "general";
      const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomCode));
      const sessionId = url.searchParams.get("sessionId") || "";
      let sessionVerified = false;
      if (sessionId) {
        try {
          const check = await room.fetch(new Request("https://internal/dev/session?sessionId=" + encodeURIComponent(sessionId)));
          sessionVerified = (await check.json()).valid === true;
        } catch {}
      }
      if (!sessionVerified && !await isDevRequest(request, room, env)) {
        return withCors(json({ error: "Unauthorized." }, 401), request);
      }
      return withCors(await room.fetch(new Request("https://internal/dev/users")), request);
    }

    // DEVELOPER ACTIONS
    if (
      url.pathname === "/api/dev/action" &&
      request.method === "POST"
    ) {
      let body;
      try {
        body = await request.json();
      } catch {
        return withCors(json({ error: "Invalid request." }, 400), request);
      }
      const action = String(body.action || "");
      const roomCode = cleanRoomCode(body.room) || "general";
      const authRoom = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomCode));
      let sessionVerified = false;
      if (body.sessionId) {
        try {
          const check = await authRoom.fetch(new Request("https://internal/dev/session?sessionId=" + encodeURIComponent(String(body.sessionId))));
          sessionVerified = (await check.json()).valid === true;
        } catch {}
      }
      if (!sessionVerified && !await isDevRequest(request, authRoom, env)) {
        return withCors(json({ error: "Unauthorized." }, 401), request);
      }

      if (
        action === "create-room" ||
        action === "delete-room"
      ) {
        const lobby = env.CHAT_ROOM.get(
          env.CHAT_ROOM.idFromName("__ROOM_LOBBY__")
        );

        return withCors(await lobby.fetch(
          new Request("https://internal/dev/action", {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify(body)
          })
        ), request);
      }

      const room = env.CHAT_ROOM.get(
        env.CHAT_ROOM.idFromName(roomCode)
      );

      return withCors(await room.fetch(
        new Request("https://internal/dev/action", {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(body)
        })
      ), request);
    }

    // HISTORY
    if (url.pathname === "/api/history") {
      const roomCode =
        cleanRoomCode(url.searchParams.get("room")) || "general";

      const room = env.CHAT_ROOM.get(
        env.CHAT_ROOM.idFromName(roomCode)
      );

      return withCors(await room.fetch(
        new Request("https://internal/api/history")
      ), request);
    }

    // WEBSOCKET
    if (
      url.pathname === "/api/ws" &&
      request.method === "GET"
    ) {
      const upgrade =
        request.headers.get("Upgrade")?.toLowerCase();

      if (upgrade !== "websocket") {
        return new Response(
          "WebSocket upgrade required.",
          { status: 426 }
        );
      }

      const roomCode =
        cleanRoomCode(url.searchParams.get("room")) || "general";

      if (roomCode !== "general") {
        const lobby = env.CHAT_ROOM.get(
          env.CHAT_ROOM.idFromName("__ROOM_LOBBY__")
        );

        const check = await lobby.fetch(
          new Request(
            "https://internal/api/rooms?check=" +
              encodeURIComponent(roomCode)
          )
        );

        const data = await check.json();

        if (!data.exists) {
          return new Response(
            "Room not found.",
            { status: 404 }
          );
        }
      }

      const room = env.CHAT_ROOM.get(
        env.CHAT_ROOM.idFromName(roomCode)
      );

      const devToken = url.searchParams.get("devToken") || "";
      let verifiedDev = isDevToken(devToken);

      if (!verifiedDev && devToken) {
        try {
          const decoded = JSON.parse(atob(devToken));
          if (decoded?.kind === "persistent-dev" && decoded.token) {
            const lobby = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("__ROOM_LOBBY__"));
            const check = await lobby.fetch(new Request(
              "https://internal/dev/validate-token?token=" + encodeURIComponent(decoded.token)
            ));
            verifiedDev = (await check.json()).valid === true;
          } else if (decoded?.kind === "session-dev") {
            verifiedDev = await isDevRequest(new Request("https://internal/dev/check", {
              headers: { "Authorization": "Bearer " + devToken }
            }), room, env);
          }
        } catch {}
      }

      if (verifiedDev) url.searchParams.set("verifiedDev", "1");
      else url.searchParams.delete("verifiedDev");

      // Forward the validated URL; the Durable Object never trusts a client-supplied DEV flag.
      return room.fetch(new Request(url.toString(), request));
    }

    return env.ASSETS.fetch(request);
  }
};


// ============================================================
// CHAT ROOM DURABLE OBJECT
// ============================================================

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.ctx = ctx;
    this.env = env;
    this.sessions = new Map();
    this.ready = false;

    // Restore hibernated WebSocket sessions.
    for (const ws of ctx.getWebSockets()) {
      try {
        const session = ws.deserializeAttachment();

        if (session) {
          this.sessions.set(ws, session);
        }
      } catch {}
    }
  }

  // ==========================================================
  // DATABASE
  // ==========================================================

  async setup() {
    if (this.ready) return;
    if (this.setupPromise) return this.setupPromise;
    this.setupPromise = (async () => {

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL DEFAULT 'Guest',
        avatar TEXT DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        edited INTEGER DEFAULT 0,
        pinned INTEGER DEFAULT 0,
        is_dev_generated INTEGER DEFAULT 0
      )
    `);

    let columns = this.ctx.storage.sql
      .exec("PRAGMA table_info(messages)")
      .toArray()
      .map(row => String(row.name));

    const addColumn = (name, sql) => {
      if (!columns.includes(name)) {
        this.ctx.storage.sql.exec(sql);
        columns.push(name);
      }
    };

    addColumn(
      "username",
      `
      ALTER TABLE messages
      ADD COLUMN username
      TEXT NOT NULL DEFAULT 'Guest'
      `
    );

    addColumn(
      "avatar",
      `
      ALTER TABLE messages
      ADD COLUMN avatar
      TEXT DEFAULT ''
      `
    );

    if (!columns.includes("text")) {
      this.ctx.storage.sql.exec(`
        ALTER TABLE messages
        ADD COLUMN text
        TEXT NOT NULL DEFAULT ''
      `);

      if (columns.includes("message")) {
        this.ctx.storage.sql.exec(`
          UPDATE messages
          SET text = message
          WHERE text = ''
          AND message IS NOT NULL
        `);
      }

      if (columns.includes("content")) {
        this.ctx.storage.sql.exec(`
          UPDATE messages
          SET text = content
          WHERE text = ''
          AND content IS NOT NULL
        `);
      }

      columns.push("text");
    }

    if (!columns.includes("created_at")) {
      this.ctx.storage.sql.exec(`
        ALTER TABLE messages
        ADD COLUMN created_at
        INTEGER NOT NULL DEFAULT 0
      `);

      if (columns.includes("timestamp")) {
        this.ctx.storage.sql.exec(`
          UPDATE messages
          SET created_at = timestamp
          WHERE created_at = 0
          AND timestamp IS NOT NULL
        `);
      }

      columns.push("created_at");
    }

    addColumn(
      "edited",
      `
      ALTER TABLE messages
      ADD COLUMN edited
      INTEGER DEFAULT 0
      `
    );

    addColumn(
      "pinned",
      `
      ALTER TABLE messages
      ADD COLUMN pinned
      INTEGER DEFAULT 0
      `
    );

    addColumn(
      "is_dev_generated",
      `
      ALTER TABLE messages
      ADD COLUMN is_dev_generated
      INTEGER DEFAULT 0
      `
    );

    this.ready = true;
    })().catch(error => {
      this.setupPromise = null;
      throw error;
    });
    return this.setupPromise;
  }

  // ==========================================================
  // DURABLE OBJECT ROUTER
  // ==========================================================

  async fetch(request) {
    const url = new URL(request.url);

    /*
     * IMPORTANT:
     *
     * WebSocket connections are handled BEFORE database setup.
     *
     * This prevents a SQLite migration/setup error from
     * preventing the WebSocket 101 handshake.
     */
    if (
      (url.pathname === "/api/ws" ||
       url.pathname === "/ws") &&
      request.method === "GET"
    ) {
      const upgrade =
        request.headers.get("Upgrade")?.toLowerCase();

      if (upgrade !== "websocket") {
        return new Response(
          "WebSocket upgrade required.",
          { status: 426 }
        );
      }

      return this.connect(url);
    }

    // Normal HTTP requests initialize the database.
    try {
      await this.setup();
    } catch (error) {
      console.error(
        "Database setup failed:",
        error
      );

      return json(
        {
          error:
            "Chat database initialization failed."
        },
        500
      );
    }

    if (url.pathname === "/api/history") {
      return json({
        messages: this.getMessages()
      });
    }

    if (
      url.pathname === "/api/rooms" &&
      request.method === "GET"
    ) {
      return this.getRooms(url);
    }

    if (
      url.pathname === "/api/rooms" &&
      request.method === "POST"
    ) {
      return this.createRoom(request);
    }

    if (url.pathname === "/room/activity") {
      const count = this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN).length;
      return json({ count });
    }

    if (url.pathname === "/dev/users") {
      return this.getDevUsers();
    }

    if (url.pathname === "/dev/auth") {
      return this.checkDevSession(url);
    }

    if (url.pathname === "/dev/session") {
      const sessionId = url.searchParams.get("sessionId") || "";
      const valid = [...this.ctx.getWebSockets()].some(ws => {
        const session = this.getSession(ws);
        return session && session.sessionId === sessionId && session.isDev === true;
      });
      return json({ valid });
    }

    if (url.pathname === "/dev/grant-token" && request.method === "POST") {
      return this.updateDevGrantToken(request, true);
    }

    if (url.pathname === "/dev/revoke-token" && request.method === "POST") {
      return this.updateDevGrantToken(request, false);
    }

    if (url.pathname === "/dev/validate-token") {
      return this.validateDevGrantToken(url);
    }

    if (url.pathname === "/dev/action") {
      return this.devAction(request);
    }

    return new Response(
      "Not found",
      { status: 404 }
    );
  }

  // ==========================================================
  // WEBSOCKET CONNECTION
  // ==========================================================

  connect(url) {
    const room =
      cleanRoomCode(
        url.searchParams.get("room")
      ) || "general";

    const username =
      cleanName(
        url.searchParams.get("name")
      ) || "Guest";

    const avatar =
      cleanAvatar(
        url.searchParams.get("avatar")
      );

    const devToken =
      url.searchParams.get("devToken") || "";

    const isDev =
      url.searchParams.get("verifiedDev") === "1" ||
      isDevToken(devToken);

    let devGrantToken = "";
    try {
      const decodedDevToken = JSON.parse(atob(devToken));
      if (decodedDevToken?.kind === "persistent-dev") {
        devGrantToken = String(decodedDevToken.token || "");
      }
    } catch {}

    /*
     * IMPORTANT FIX:
     *
     * Accept the WebSocket BEFORE doing SQLite setup.
     *
     * Previously setup() was awaited here. If the database
     * migration/setup failed, the WebSocket never reached
     * the 101 handshake and the client stayed "Disconnected".
     */

    const pair =
      new WebSocketPair();

    const client = pair[0];
    const server = pair[1];

    const session = {
      username,
      avatar,
      room,
      isDev,
      devGrantToken,
      joinedAt: Date.now(),
      sessionId: crypto.randomUUID(),
      lastMessageAt: 0
    };

    /*
     * Accept WebSocket first.
     */
    this.ctx.acceptWebSocket(server);

    /*
     * Then store the session.
     */
    server.serializeAttachment(session);

    this.sessions.set(
      server,
      session
    );

    /*
     * Database setup happens AFTER the WebSocket handshake
     * has been accepted.
     */
    this.setup()
      .then(() => {
        try {
          server.send(
            JSON.stringify({
              type: "history",
              sessionId: session.sessionId,
              messages: this.getMessages()
            })
          );
        } catch {}

        this.sendMembers();
      })
      .catch(error => {
        console.error(
          "WebSocket database setup failed:",
          error
        );

        this.send(
          server,
          {
            type: "error",
            message:
              "Chat database initialization failed."
          }
        );

        try {
          server.close(
            1011,
            "Database initialization failed"
          );
        } catch {}
      });

    /*
     * Return the WebSocket handshake immediately.
     */
    return new Response(
      null,
      {
        status: 101,
        webSocket: client
      }
    );
  }

  // ==========================================================
  // WEBSOCKET MESSAGES
  // ==========================================================

  async webSocketMessage(
    ws,
    message
  ) {
    const session =
      this.getSession(ws);

    if (!session) return;

    let data;

    try {
      data =
        typeof message === "string"
          ? JSON.parse(message)
          : JSON.parse(
              new TextDecoder().decode(message)
            );
    } catch {
      this.send(
        ws,
        {
          type: "error",
          message: "Invalid message."
        }
      );

      return;
    }

    try {
      await this.setup();
    } catch (error) {
      console.error("WebSocket database setup failed:", error);
      this.send(ws, { type: "error", message: "Chat is still starting. Please try again in a moment." });
      return;
    }

    const action =
      data.action ||
      data.type;

    if (action === "message") {
      await this.sendMessage(
        session,
        data.text ?? data.message
      );
      return;
    }

    if (action === "dm") {
      const text = String(data.text || "").trim();
      const targetSessionId = String(data.targetSessionId || "");
      if (!text || text.length > 2000 || !targetSessionId || targetSessionId === session.sessionId) {
        this.send(ws, { type: "error", message: "Invalid private message." });
        return;
      }
      let targetSocket = null;
      let targetSession = null;
      for (const candidate of this.ctx.getWebSockets()) {
        if (candidate.readyState !== WebSocket.OPEN) continue;
        const candidateSession = this.getSession(candidate);
        if (candidateSession && candidateSession.sessionId === targetSessionId) {
          targetSocket = candidate;
          targetSession = candidateSession;
          break;
        }
      }
      if (!targetSocket || !targetSession) {
        this.send(ws, { type: "error", message: "That person is no longer online in this room." });
        return;
      }
      const payload = {
        type: "dm_message",
        fromSessionId: session.sessionId,
        toSessionId: targetSession.sessionId,
        fromUsername: session.username,
        toUsername: targetSession.username,
        text,
        createdAt: Date.now()
      };
      this.send(targetSocket, payload);
      this.send(ws, payload);
      return;
    }

    if (action === "edit") {
      await this.editMessage(
        session,
        data.id,
        data.text ?? data.message
      );
      return;
    }

    if (action === "delete") {
      await this.deleteMessage(
        session,
        data.id
      );
      return;
    }

    if (action === "pin") {
      await this.pinMessage(
        session,
        data.id
      );
    }
  }

  webSocketClose(ws) {
    this.sessions.delete(ws);
    this.sendMembers();
  }

  webSocketError(ws) {
    this.sessions.delete(ws);
    this.sendMembers();
  }

  // ==========================================================
  // SESSION
  // ==========================================================

  getSession(ws) {
    try {
      const session =
        ws.deserializeAttachment();

      if (session) {
        return session;
      }
    } catch {}

    return this.sessions.get(ws);
  }

  // ==========================================================
  // MESSAGES
  // ==========================================================

  getMessages() {
    const rows =
      this.ctx.storage.sql
        .exec(`
          SELECT
            id,
            username,
            avatar,
            text,
            created_at,
            edited,
            pinned,
            is_dev_generated
          FROM messages
          ORDER BY created_at ASC
          LIMIT 500
        `)
        .toArray();

    return rows.map(row => ({
      id: String(row.id),
      username:
        String(row.username || "Guest"),
      avatar:
        String(row.avatar || ""),
      text:
        String(row.text || ""),
      created_at:
        Number(row.created_at || Date.now()),
      edited:
        Boolean(row.edited),
      pinned:
        Boolean(row.pinned)
    }));
  }

  async sendMessage(
    session,
    text,
    custom = {}
  ) {
    text =
      String(text || "").trim();

    if (
      !text ||
      text.length > 2000
    ) {
      return;
    }

    const now = Date.now();

    const slow =
      Number(
        (await this.ctx.storage.get("slowMode")) || 0
      );

    if (
      !session.isDev &&
      slow > 0 &&
      now - session.lastMessageAt <
        slow * 1000
    ) {
      this.sendToSession(
        session,
        {
          type: "error",
          message:
            `Slow mode: wait ${Math.ceil(
              (
                slow * 1000 -
                (
                  now -
                  session.lastMessageAt
                )
              ) / 1000
            )} seconds.`
        }
      );

      return;
    }

    const locked =
      Boolean(
        await this.ctx.storage.get("locked")
      );

    if (
      locked &&
      !session.isDev
    ) {
      this.sendToSession(
        session,
        {
          type: "error",
          message:
            "This room is currently locked."
        }
      );

      return;
    }

    session.lastMessageAt = now;

    const message = {
      id: crypto.randomUUID(),

      username:
        cleanName(
          custom.username ||
            session.username
        ) || "Guest",

      avatar:
        cleanAvatar(
          custom.avatar ||
            session.avatar
        ),

      text,

      created_at:
        Number(custom.created_at) || now,

      edited: false,
      pinned: false
    };

    this.ctx.storage.sql.exec(
      `
      INSERT INTO messages(
        id,
        username,
        avatar,
        text,
        created_at,
        edited,
        pinned,
        is_dev_generated
      )
      VALUES(?,?,?,?,?,?,?,?)
      `,
      message.id,
      message.username,
      message.avatar,
      message.text,
      message.created_at,
      0,
      0,
      custom.devGenerated ? 1 : 0
    );

    this.broadcast({
      type: "message",
      message
    });
  }

  async editMessage(
    session,
    id,
    text
  ) {
    text =
      String(text || "").trim();

    if (
      !id ||
      !text ||
      text.length > 2000
    ) {
      return;
    }

    const old =
      this.ctx.storage.sql
        .exec(
          "SELECT * FROM messages WHERE id=?",
          id
        )
        .toArray()[0];

    if (!old) return;

    if (
      !session.isDev &&
      old.username !== session.username
    ) {
      return;
    }

    this.ctx.storage.sql.exec(
      `
      UPDATE messages
      SET text = ?, edited = 1
      WHERE id = ?
      `,
      text,
      id
    );

    const updated = {
      id: String(old.id),
      username: String(old.username),
      avatar: String(old.avatar || ""),
      text,
      created_at: Number(old.created_at),
      edited: true,
      pinned: Boolean(old.pinned)
    };

    this.broadcast({
      type: "message_edit",
      message: updated,
      id: updated.id
    });
  }

  async deleteMessage(
    session,
    id
  ) {
    if (!id) return;

    const old =
      this.ctx.storage.sql
        .exec(
          "SELECT * FROM messages WHERE id=?",
          id
        )
        .toArray()[0];

    if (!old) return;

    if (
      !session.isDev &&
      old.username !== session.username
    ) {
      return;
    }

    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id=?",
      id
    );

    this.broadcast({
      type: "message_delete",
      id
    });
  }

  async pinMessage(
    session,
    id
  ) {
    if (!id) return;

    const old =
      this.ctx.storage.sql
        .exec(
          "SELECT * FROM messages WHERE id=?",
          id
        )
        .toArray()[0];

    if (!old) return;

    if (
      !session.isDev &&
      old.username !== session.username
    ) {
      return;
    }

    const pinned =
      !Boolean(old.pinned);

    this.ctx.storage.sql.exec(
      `
      UPDATE messages
      SET pinned = ?
      WHERE id = ?
      `,
      pinned ? 1 : 0,
      id
    );

    const updated = {
      id: String(old.id),
      username: String(old.username),
      avatar: String(old.avatar || ""),
      text: String(old.text || ""),
      created_at: Number(old.created_at),
      edited: Boolean(old.edited),
      pinned
    };

    this.broadcast({
      type: "message_edit",
      message: updated,
      id: updated.id
    });
  }

  // ==========================================================
  // SOCKET HELPERS
  // ==========================================================

  sendToSession(
    session,
    payload
  ) {
    for (
      const ws of this.ctx.getWebSockets()
    ) {
      const current =
        this.getSession(ws);

      if (
        current &&
        current.sessionId ===
          session.sessionId
      ) {
        this.send(ws, payload);
        return;
      }
    }
  }

  send(ws, payload) {
    try {
      if (
        ws.readyState ===
        WebSocket.OPEN
      ) {
        ws.send(
          JSON.stringify(payload)
        );
      }
    } catch {}
  }

  broadcast(payload) {
    const encoded =
      JSON.stringify(payload);

    for (
      const ws of this.ctx.getWebSockets()
    ) {
      try {
        if (
          ws.readyState ===
          WebSocket.OPEN
        ) {
          ws.send(encoded);
        }
      } catch {}
    }
  }

  async sendMembers() {
    const members = [];

    for (
      const ws of this.ctx.getWebSockets()
    ) {
      if (
        ws.readyState !==
        WebSocket.OPEN
      ) {
        continue;
      }

      const session =
        this.getSession(ws);

      if (!session) continue;

      members.push({
        username: session.username,
        avatar: session.avatar || "",
        sessionId: session.sessionId
      });
    }

    this.broadcast({
      type: "members",
      members
    });
  }

  // ==========================================================
  // DEVELOPER USERS
  // ==========================================================

  async checkDevSession(url) {
    const sessionId = url.searchParams.get("sessionId") || "";
    const token = url.searchParams.get("token") || "";
    const valid = [...this.ctx.getWebSockets()].some(ws => {
      const session = this.getSession(ws);
      return session && session.sessionId === sessionId && session.isDev === true && session.devSessionToken === token;
    });
    return json({ valid });
  }

  async updateDevGrantToken(request, grant) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const token = String(body.token || "");
    if (!token || token.length > 200) return json({ error: "Invalid token." }, 400);
    let tokens = await this.ctx.storage.get("devGrantTokens");
    if (!Array.isArray(tokens)) tokens = [];
    if (grant) {
      if (!tokens.includes(token)) tokens.push(token);
    } else {
      tokens = tokens.filter(item => item !== token);
    }
    await this.ctx.storage.put("devGrantTokens", tokens);
    return json({ success: true });
  }

  async validateDevGrantToken(url) {
    const token = url.searchParams.get("token") || "";
    const tokens = await this.ctx.storage.get("devGrantTokens");
    return json({ valid: Array.isArray(tokens) && tokens.includes(token) });
  }

  async getDevUsers() {
    const users = [];

    for (
      const ws of this.ctx.getWebSockets()
    ) {
      const session =
        this.getSession(ws);

      if (session) {
        users.push({
          username: session.username,
          avatar: session.avatar || "",
          room: session.room,
          sessionId: session.sessionId,
          isDev: !!session.isDev
        });
      }
    }

    return json({ users });
  }

  // ==========================================================
  // DEVELOPER ACTIONS
  // ==========================================================

  async devAction(request) {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(
        { error: "Invalid request." },
        400
      );
    }

    const action =
      String(body.action || "");

    if (action === "grant-dev" || action === "revoke-dev") {
      if (body.permissionPasskey !== DEV_PERMISSION_PASSKEY) {
        return json({ error: "Incorrect permissions passkey." }, 401);
      }
      const target = [...this.ctx.getWebSockets()].map(ws => ({ ws, session: this.getSession(ws) })).find(item =>
        item.session && item.session.sessionId === String(body.targetSessionId || "")
      );
      if (!target) return json({ error: "That user is no longer online in this room." }, 404);
      const { ws, session } = target;
      this.sessions.set(ws, session);
      const lobby = this.env.CHAT_ROOM.get(this.env.CHAT_ROOM.idFromName("__ROOM_LOBBY__"));
      if (action === "grant-dev") {
        const persistentToken = crypto.randomUUID();
        const stored = await lobby.fetch(new Request("https://internal/dev/grant-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: persistentToken })
        }));
        if (!stored.ok) return json({ error: "Could not save DEV permission." }, 500);
        session.isDev = true;
        session.devSessionToken = crypto.randomUUID();
        session.devGrantToken = persistentToken;
        ws.serializeAttachment(session);
        this.send(ws, { type: "dev_permission", granted: true, sessionId: session.sessionId, token: persistentToken, room: session.room });
      } else {
        if (session.devGrantToken) {
          await lobby.fetch(new Request("https://internal/dev/revoke-token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: session.devGrantToken })
          }));
        }
        session.isDev = false;
        session.devSessionToken = "";
        session.devGrantToken = "";
        ws.serializeAttachment(session);
        this.send(ws, { type: "dev_permission", granted: false });
      }
      await this.sendMembers();
      return json({ success: true });
    }

    if (action === "edit-profile") {
      const targetSessionId = String(body.targetSessionId || "");
      const target = [...this.ctx.getWebSockets()].map(ws => ({ ws, session: this.getSession(ws) })).find(item =>
        item.session && item.session.sessionId === targetSessionId
      );
      if (!target) return json({ error: "That user is no longer online in this room." }, 404);
      const { ws, session } = target;
      const username = cleanName(body.username);
      if (!username) return json({ error: "Display name cannot be empty." }, 400);
      const avatar = cleanAvatar(body.avatar);
      session.username = username;
      session.avatar = avatar;
      this.sessions.set(ws, session);
      ws.serializeAttachment(session);
      this.send(ws, { type: "profile_updated", sessionId: session.sessionId, username, avatar });
      await this.sendMembers();
      return json({ success: true, username, avatar });
    }
    if (action === "create-room") {
      return this.createDevRoom(body);
    }

    if (action === "delete-room") {
      return this.deleteDevRoom(body);
    }

    if (action === "send-as") {
      await this.sendMessage(
        {
          username: "Developer",
          avatar: "",
          isDev: true,
          lastMessageAt: 0
        },
        body.text,
        {
          username: body.username,
          avatar: body.avatar,
          created_at: body.created_at,
          devGenerated: true
        }
      );

      return json({ success: true });
    }

    if (action === "announcement") {
      const text =
        String(body.text || "")
          .trim()
          .slice(0, 1000);

      if (text) {
        this.broadcast({
          type: "announcement",
          text
        });
      }

      return json({ success: true });
    }

    if (action === "effect") {
      this.broadcast({
        type: "effect",
        effect:
          String(body.effect || "shake")
      });

      return json({ success: true });
    }

    if (action === "clear-room") {
      this.ctx.storage.sql.exec(
        "DELETE FROM messages"
      );

      this.broadcast({
        type: "history",
        messages: []
      });

      return json({ success: true });
    }

    if (action === "lock-room") {
      await this.ctx.storage.put(
        "locked",
        true
      );

      this.broadcast({
        type: "announcement",
        text:
          "This room has been locked by a developer."
      });

      return json({ success: true });
    }

    if (action === "unlock-room") {
      await this.ctx.storage.delete(
        "locked"
      );

      this.broadcast({
        type: "announcement",
        text:
          "This room has been unlocked."
      });

      return json({ success: true });
    }

    if (action === "slow-mode") {
      const seconds =
        Math.max(
          0,
          Math.min(
            300,
            Number(body.seconds) || 0
          )
        );

      if (seconds) {
        await this.ctx.storage.put(
          "slowMode",
          seconds
        );
      } else {
        await this.ctx.storage.delete(
          "slowMode"
        );
      }

      return json({
        success: true,
        seconds
      });
    }

    if (
      action === "kick" ||
      action === "timeout"
    ) {
      const targetSessionId = String(body.targetSessionId || "");
      const targetName = cleanName(body.target);

      const seconds =
        Math.max(
          1,
          Math.min(
            86400,
            Number(body.seconds) || 60
          )
        );

      for (
        const ws of this.ctx.getWebSockets()
      ) {
        const session =
          this.getSession(ws);

        if (
          !session ||
          (targetSessionId ? session.sessionId !== targetSessionId : session.username !== targetName)
        ) {
          continue;
        }

        this.send(
          ws,
          {
            type: "error",
            message:
              action === "kick"
                ? "You were kicked from the chatroom."
                : `You were timed out for ${seconds} seconds.`
          }
        );

        try {
          ws.close(
            action === "kick"
              ? 4001
              : 4002,
            action === "kick"
              ? "Kicked"
              : "Timed out"
          );
        } catch {}
      }

      return json({ success: true });
    }

    return json(
      {
        error:
          "Unknown developer action."
      },
      400
    );
  }

  // ==========================================================
  // ROOMS
  // ==========================================================

  async getRooms(url) {
    let rooms =
      await this.ctx.storage.get("rooms");

    if (!Array.isArray(rooms)) {
      rooms = [];
    }

    if (
      !rooms.some(
        room => room.code === "general"
      )
    ) {
      rooms.unshift({
        name: "General",
        code: "general"
      });

      await this.ctx.storage.put(
        "rooms",
        rooms
      );
    }

    const check =
      url.searchParams.get("check");

    if (check) {
      return json({
        exists:
          rooms.some(
            room =>
              room.code ===
              cleanRoomCode(check)
          )
      });
    }

    return json({ rooms });
  }

  async createRoom(request) {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(
        { error: "Invalid request." },
        400
      );
    }

    const name =
      cleanRoomName(body.name);

    const code =
      cleanRoomCode(body.code);

    if (!name) {
      return json(
        {
          error:
            "Room name is required."
        },
        400
      );
    }

    if (
      !/^[a-z0-9_-]{2,30}$/.test(code)
    ) {
      return json(
        { error: "Invalid room code." },
        400
      );
    }

    let rooms =
      await this.ctx.storage.get("rooms");

    if (!Array.isArray(rooms)) {
      rooms = [];
    }

    if (
      rooms.some(
        room => room.code === code
      )
    ) {
      return json(
        {
          error:
            "That room already exists."
        },
        409
      );
    }

    const room = {
      name,
      code
    };

    rooms.push(room);

    await this.ctx.storage.put(
      "rooms",
      rooms
    );

    return json({
      success: true,
      room
    });
  }

  async createDevRoom(body) {
    const name =
      cleanRoomName(body.name);

    const code =
      cleanRoomCode(body.code);

    if (
      !name ||
      !/^[a-z0-9_-]{2,30}$/.test(code)
    ) {
      return json(
        { error: "Invalid room." },
        400
      );
    }

    let rooms =
      await this.ctx.storage.get("rooms");

    if (!Array.isArray(rooms)) {
      rooms = [];
    }

    if (
      rooms.some(
        room => room.code === code
      )
    ) {
      return json(
        {
          error:
            "That room already exists."
        },
        409
      );
    }

    const room = {
      name,
      code
    };

    rooms.push(room);

    await this.ctx.storage.put(
      "rooms",
      rooms
    );

    return json({
      success: true,
      room
    });
  }

  async deleteDevRoom(body) {
    const code =
      cleanRoomCode(body.room);

    if (
      !code ||
      code === "general"
    ) {
      return json(
        {
          error:
            "That room cannot be deleted."
        },
        400
      );
    }

    let rooms =
      await this.ctx.storage.get("rooms");

    if (!Array.isArray(rooms)) {
      rooms = [];
    }

    const next =
      rooms.filter(
        room => room.code !== code
      );

    await this.ctx.storage.put(
      "rooms",
      next
    );

    return json({
      success: true
    });
  }
}


// ============================================================
// HELPERS
// ============================================================

function cleanName(v) {
  return String(v || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 24);
}

function cleanRoomName(v) {
  return String(v || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 40);
}

function cleanRoomCode(v) {
  return String(v || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 30);
}

function cleanAvatar(v) {
  const s =
    String(v || "").trim();

  if (
    s.startsWith("https://") ||
    s.startsWith("http://")
  ) {
    return s.slice(0, 500);
  }

  return "";
}

function corsHeaders(origin) {
  return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
}

function withCors(response, request) {
  const headers = new Headers(response.headers);
  if (request.headers.get("Origin") === "https://afterhours-chat.pages.dev") {
    for (const [key, value] of Object.entries(corsHeaders("https://afterhours-chat.pages.dev"))) headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(
  data,
  status = 200
) {
  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        "Content-Type":
          "application/json",
        "Cache-Control":
          "no-store",
        ...corsHeaders("${origin}")
      }
    }
  );
}

function isDevToken(token) {
  if (!token) {
    return false;
  }

  try {
    const data =
      JSON.parse(atob(token));

    return (
      data &&
      data.dev === true &&
      data.secret === DEV_PASSKEY
    );
  } catch {
    return false;
  }
}

async function isDevRequest(request, room, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return false;
  const token = header.slice(7).trim();
  if (isDevToken(token)) return true;
  try {
    const data = JSON.parse(atob(token));
    if (data?.kind === "persistent-dev" && data.token) {
      const lobby = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("__ROOM_LOBBY__"));
      const response = await lobby.fetch(new Request(
        "https://internal/dev/validate-token?token=" + encodeURIComponent(data.token)
      ));
      return (await response.json()).valid === true;
    }
    if (!data || data.kind !== "session-dev" || !data.sessionId || !data.token) return false;
    const authRoom = data.room
      ? env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(cleanRoomCode(data.room)))
      : room;
    const response = await authRoom.fetch(new Request(
      "https://internal/dev/auth?sessionId=" + encodeURIComponent(data.sessionId) +
      "&token=" + encodeURIComponent(data.token)
    ));
    const result = await response.json();
    return result.valid === true;
  } catch {
    return false;
  }
}