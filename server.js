const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 2e8 // 200MB
});

const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
require('dotenv').config();
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const fs = require('fs');
const path = require('path');
const db = new Database('chat.db');

// Ensure uploads directory exists (fallback)
if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
    fs.mkdirSync(path.join(__dirname, 'uploads'));
}

// Configure Cloudinary (if env vars are present)
let storage;
if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET
    });

    storage = new CloudinaryStorage({
        cloudinary: cloudinary,
        params: {
            folder: 'shadils-chat-uploads',
            resource_type: 'auto', // Allow images, videos, audio, raw files
            allowed_formats: ['jpg', 'png', 'jpeg', 'gif', 'mp4', 'webm', 'mp3', 'pdf', 'doc', 'docx', 'txt'],
        },
    });
    console.log("[STORAGE] Using Cloudinary Storage");
} else {
    // Fallback to local disk storage
    storage = multer.diskStorage({
        destination: (req, file, cb) => {
            cb(null, 'uploads/');
        },
        filename: (req, file, cb) => {
            const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
            const ext = path.extname(file.originalname);
            const name = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9]/g, '_');
            cb(null, name + '-' + uniqueSuffix + ext);
        }
    });
    console.log("[STORAGE] Using Local Disk Storage (Warning: Files are ephemeral on Render)");
}

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT,
    name TEXT,
    avatar TEXT,
    session_token TEXT,
    last_login DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_guest INTEGER DEFAULT 0,
    bio TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    user TEXT,
    avatar TEXT,
    content TEXT,
    type TEXT,
    time INTEGER,
    room TEXT,
    user_id INTEGER,
    reactions TEXT DEFAULT '[]',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS user_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    original_name TEXT,
    file_path TEXT NOT NULL,
    file_type TEXT,
    file_size INTEGER,
    uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER,
    following_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (follower_id, following_id),
    FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS pinned_messages (
    room TEXT PRIMARY KEY,
    message_id TEXT,
    pinned_by TEXT,
    pinned_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages(user_id);
  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room);
  CREATE INDEX IF NOT EXISTS idx_user_files_user_id ON user_files(user_id);
`);

// Migration: Add reactions column if it doesn't exist
try {
    db.prepare("ALTER TABLE messages ADD COLUMN reactions TEXT DEFAULT '[]'").run();
    console.log("[DB] Migration: Added 'reactions' column to 'messages' table.");
} catch (err) {
    if (!err.message.includes("duplicate column name")) {
        console.error("[DB] Migration error (reactions column):", err.message);
    }
}

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    next();
});

app.use(express.json({ limit: '500mb' }));
app.use(express.urlencoded({ limit: '500mb', extended: true }));
app.use(express.static(__dirname));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.get('/health', (req, res) => res.json({ status: 'ok' }));



const upload = multer({
    storage: storage,
    limits: { fileSize: 200 * 1024 * 1024 } // 200MB
});

// File Upload Endpoint
app.post('/upload', (req, res) => {
    upload.single('file')(req, res, (err) => {
        if (err instanceof multer.MulterError) {
            console.error("[UPLOAD] Multer error:", err);
            return res.status(400).json({ error: `Upload error: ${err.message}` });
        } else if (err) {
            console.error("[UPLOAD] Unknown error:", err);
            return res.status(500).json({ error: `Server error: ${err.message}` });
        }

        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const { type } = req.body;
        // Determine URL based on storage type
        let fileUrl;
        if (req.file.path && req.file.path.startsWith('http')) {
            fileUrl = req.file.path; // Cloudinary URL
        } else {
            fileUrl = `/uploads/${req.file.filename}`; // Local URL
        }

        console.log(`[UPLOAD] Success! Type: ${type}, URL: ${fileUrl}`);

        // Return URL
        res.json({ url: fileUrl, originalName: req.file.originalname, size: req.file.size });
    });
});



const connectedUsers = {}; // socket.id -> { name, avatar, username }
const reactionMemory = new Map(); // msgId -> [reactions] (Fallback storage)

io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);

    // Join (Anonymous or Logged In)
    socket.on('join', (userData) => {
        // userData: { name, avatar, username (optional), userId (optional) }
        connectedUsers[socket.id] = userData;

        // Enhance user data with follower/following count
        const user = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(userData.username || userData.name, userData.name);
        if (user) {
            const followers = db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').get(user.id);
            const following = db.prepare('SELECT COUNT(*) as count FROM follows WHERE follower_id = ?').get(user.id);
            connectedUsers[socket.id].followerCount = followers.count;
            connectedUsers[socket.id].followingCount = following.count;
        }

        io.emit('update_users', Object.values(connectedUsers));

        // Send history from DB
        const room = userData.room || 'global';
        let history = db.prepare('SELECT id, user, avatar, content, type, time, room, reactions FROM messages WHERE room = ? ORDER BY time DESC LIMIT 50').all(room);

        // Parse JSON content for files/objects AND merge in-memory reactions
        history = history.map(row => {
            if (row.type === 'file') {
                try { row.content = JSON.parse(row.content); } catch (e) { }
            }
            // Merge in-memory reactions if available
            if (reactionMemory.has(row.id)) {
                row.reactions = reactionMemory.get(row.id);
            } else if (typeof row.reactions === 'string') {
                try { row.reactions = JSON.parse(row.reactions); } catch (e) { row.reactions = []; }
            }
            return row;
        });

        socket.emit('history', history.reverse());

        // Send current pinned message for this room
        const pinned = db.prepare('SELECT m.*, p.pinned_by FROM messages m JOIN pinned_messages p ON m.id = p.message_id WHERE p.room = ?').get(room || 'global');
        if (pinned) {
            socket.emit('pin_update', pinned);
        } else {
            socket.emit('pin_update', null);
        }
    });

    // Fetch full history for syncing (Global + Private)
    socket.on('get_user_history', (userData) => {
        const { name } = userData;
        if (!name) return;

        console.log(`[SYNC] Fetching full history for user: ${name}`);

        // 1. Get Global messages
        const globalHistory = db.prepare("SELECT id, user, avatar, content, type, time, room, reactions FROM messages WHERE room = 'global' ORDER BY time DESC LIMIT 500").all();

        // 2. Get Private messages involving this user
        // Private rooms are named 'UserA_UserB'
        const privateHistory = db.prepare("SELECT id, user, avatar, content, type, time, room, reactions FROM messages WHERE room LIKE ? AND room != 'global' ORDER BY time DESC LIMIT 500").all(`%${name}%`);

        let combined = [...globalHistory, ...privateHistory].map(row => {
            if (row.type === 'file') {
                try { row.content = JSON.parse(row.content); } catch (e) { }
            }
            // Merge in-memory reactions if available
            if (reactionMemory.has(row.id)) {
                row.reactions = reactionMemory.get(row.id);
            } else if (typeof row.reactions === 'string') {
                try { row.reactions = JSON.parse(row.reactions); } catch (e) { row.reactions = []; }
            }
            return row;
        });

        // Sort combined history by time ASC before sending
        combined.sort((a, b) => a.time - b.time);

        socket.emit('history_sync', combined);
    });


    // Account: Register
    socket.on('register_account', async (data) => {
        const { username, password, name, avatar } = data;
        console.log(`[AUTH] Register attempt for username: ${username}`);
        try {
            const hashedPassword = await bcrypt.hash(password, 10);
            const stmt = db.prepare('INSERT INTO users (username, password, name, avatar) VALUES (?, ?, ?, ?)');
            stmt.run(username, hashedPassword, name, avatar);
            console.log(`[AUTH] Registration successful for: ${username}`);
            socket.emit('register_response', { success: true, message: 'Account created!' });
        } catch (err) {
            console.error(`[AUTH] Registration error for ${username}:`, err.message);
            socket.emit('register_response', { success: false, message: 'Username already exists or error occurred' });
        }
    });

    // Account: Login
    socket.on('login_account', async (data) => {
        const { username, password } = data;
        console.log(`[AUTH] Login attempt for username: ${username}`);
        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

        if (user && await bcrypt.compare(password, user.password)) {
            console.log(`[AUTH] Login successful for: ${username}`);

            // Generate session token
            const sessionToken = require('crypto').randomBytes(32).toString('hex');
            const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

            // Update session token and last login
            db.prepare('UPDATE users SET session_token = ?, last_login = CURRENT_TIMESTAMP WHERE username = ?')
                .run(sessionToken, username);

            // Fetch following list
            const followingList = db.prepare(`
                SELECT u.username, u.name 
                FROM users u 
                JOIN follows f ON u.id = f.following_id 
                WHERE f.follower_id = ?
            `).all(user.id).map(u => u.username || u.name);

            socket.emit('login_response', {
                success: true,
                user: { id: user.id, name: user.name, avatar: user.avatar, username: user.username, bio: user.bio },
                sessionToken,
                followingList,
                triggerHistorySync: true
            });
        } else {
            console.warn(`[AUTH] Login failed for: ${username}`);
            socket.emit('login_response', { success: false, message: 'Invalid credentials' });
        }
    });

    // Account: Auto-login with session token
    socket.on('auto_login', async (data) => {
        const { sessionToken } = data;
        console.log(`[AUTH] Auto-login attempt with token`);

        const user = db.prepare('SELECT * FROM users WHERE session_token = ?').get(sessionToken);

        if (user) {
            console.log(`[AUTH] Auto-login successful for: ${user.username}`);

            // Update last login
            db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE username = ?')
                .run(user.username);

            // Fetch following list
            const followingList = db.prepare(`
                SELECT u.username, u.name 
                FROM users u 
                JOIN follows f ON u.id = f.following_id 
                WHERE f.follower_id = ?
            `).all(user.id).map(u => u.username || u.name);

            socket.emit('auto_login_response', {
                success: true,
                user: { id: user.id, name: user.name, avatar: user.avatar, username: user.username, bio: user.bio },
                followingList
            });
        } else {
            console.warn(`[AUTH] Auto-login failed: Invalid or expired token`);
            socket.emit('auto_login_response', { success: false, message: 'Invalid or expired session' });
        }
    });

    // Check username availability
    socket.on('check_username', (data) => {
        const { username } = data;
        const existing = db.prepare('SELECT username FROM users WHERE username = ?').get(username);
        socket.emit('username_check_response', { available: !existing });
    });

    // Change password
    socket.on('change_password', async (data) => {
        const { username, currentPassword, newPassword } = data;
        console.log(`[AUTH] Password change attempt for: ${username}`);

        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

        if (user && await bcrypt.compare(currentPassword, user.password)) {
            const hashedPassword = await bcrypt.hash(newPassword, 10);
            db.prepare('UPDATE users SET password = ? WHERE username = ?')
                .run(hashedPassword, username);

            console.log(`[AUTH] Password changed successfully for: ${username}`);
            socket.emit('change_password_response', { success: true, message: 'Password updated' });
        } else {
            console.warn(`[AUTH] Password change failed for: ${username}`);
            socket.emit('change_password_response', { success: false, message: 'Current password is incorrect' });
        }
    });

    // Delete account
    socket.on('delete_account', (data) => {
        const { username } = data;
        console.log(`[AUTH] Account deletion request for: ${username}`);

        try {
            // Delete user
            db.prepare('DELETE FROM users WHERE username = ?').run(username);

            // Optionally delete user's messages
            // db.prepare('DELETE FROM messages WHERE user = ?').run(username);

            console.log(`[AUTH] Account deleted: ${username}`);
            socket.emit('delete_account_response', { success: true, message: 'Account deleted' });
        } catch (err) {
            console.error(`[AUTH] Account deletion error for ${username}:`, err.message);
            socket.emit('delete_account_response', { success: false, message: 'Failed to delete account' });
        }
    });

    // Follow / Unfollow
    socket.on('follow_user', async (data) => {
        const { followerUsername, followingUsername } = data;
        console.log(`[FOLLOW] ${followerUsername} following ${followingUsername}`);
        try {
            const follower = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followerUsername, followerUsername);
            const following = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followingUsername, followingUsername);

            if (follower && following) {
                db.prepare('INSERT OR IGNORE INTO follows (follower_id, following_id) VALUES (?, ?)').run(follower.id, following.id);
                const followers = db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').get(following.id);

                // Update connected user objects
                Object.keys(connectedUsers).forEach(id => {
                    if (connectedUsers[id].username === followingUsername || connectedUsers[id].name === followingUsername) {
                        connectedUsers[id].followerCount = followers.count;
                    }
                });

                io.emit('update_users', Object.values(connectedUsers));
                socket.emit('follow_response', { success: true, count: followers.count });

                // Real-time update for the specific recipient if they are online
                io.emit('follower_update', { username: followingUsername, count: followers.count });

                // NEW: Send notification to the followed user
                const recipientSocketId = Object.keys(connectedUsers).find(id =>
                    connectedUsers[id].username === followingUsername ||
                    connectedUsers[id].name === followingUsername
                );
                if (recipientSocketId) {
                    io.to(recipientSocketId).emit('follower_alert', {
                        followerName: followerUsername,
                        followerAvatar: follower.avatar
                    });
                }
            }
        } catch (err) {
            console.error("[FOLLOW] Error:", err);
        }
    });

    socket.on('unfollow_user', async (data) => {
        const { followerUsername, followingUsername } = data;
        console.log(`[UNFOLLOW] ${followerUsername} unfollowing ${followingUsername}`);
        try {
            const follower = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followerUsername, followerUsername);
            const following = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followingUsername, followingUsername);

            if (follower && following) {
                db.prepare('DELETE FROM follows WHERE follower_id = ? AND following_id = ?').run(follower.id, following.id);
                const followers = db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').get(following.id);

                // Update connected user objects
                Object.keys(connectedUsers).forEach(id => {
                    if (connectedUsers[id].username === followingUsername || connectedUsers[id].name === followingUsername) {
                        connectedUsers[id].followerCount = followers.count;
                    }
                });

                io.emit('update_users', Object.values(connectedUsers));
                socket.emit('follow_response', { success: true, count: followers.count });

                io.emit('follower_update', { username: followingUsername, count: followers.count });
            }
        } catch (err) {
            console.error("[UNFOLLOW] Error:", err);
        }
    });

    socket.on('check_follow_status', (data) => {
        const { followerUsername, followingUsername } = data;
        try {
            const follower = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followerUsername, followerUsername);
            const following = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(followingUsername, followingUsername);

            if (follower && following) {
                const follow = db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?').get(follower.id, following.id);
                const followers = db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').get(following.id);
                socket.emit('follow_status', { isFollowing: !!follow, count: followers.count });
            }
        } catch (err) {
            console.error("[STATUS] Error:", err);
        }
    });

    socket.on('get_user_profile', (username) => {
        try {
            const user = db.prepare('SELECT id, username, name, avatar, bio, created_at FROM users WHERE username = ? OR name = ?').get(username, username);
            if (user) {
                const followers = db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').get(user.id);
                const followingCount = db.prepare('SELECT COUNT(*) as count FROM follows WHERE follower_id = ?').get(user.id);
                socket.emit('user_profile_response', {
                    ...user,
                    followersCount: followers.count,
                    followingCount: followingCount.count
                });
            }
        } catch (err) {
            console.error("[PROFILE] Error:", err);
        }
    });

    socket.on('update_bio', (data) => {
        const { username, bio } = data;
        try {
            db.prepare('UPDATE users SET bio = ? WHERE username = ? OR name = ?').run(bio, username, username);
            socket.emit('update_bio_response', { success: true, bio });
        } catch (err) {
            console.error("[BIO] Error:", err);
            socket.emit('update_bio_response', { success: false });
        }
    });

    socket.on('get_follows_list', ({ username, type }) => {
        try {
            const user = db.prepare('SELECT id FROM users WHERE username = ? OR name = ?').get(username, username);
            if (!user) return;

            let list = [];
            if (type === 'followers') {
                list = db.prepare(`
                    SELECT u.username, u.name, u.avatar 
                    FROM users u 
                    JOIN follows f ON u.id = f.follower_id 
                    WHERE f.following_id = ?
                `).all(user.id);
            } else {
                list = db.prepare(`
                    SELECT u.username, u.name, u.avatar 
                    FROM users u 
                    JOIN follows f ON u.id = f.following_id 
                    WHERE f.follower_id = ?
                `).all(user.id);
            }
            socket.emit('follows_list_response', { list, type });
        } catch (err) {
            console.error("[LIST] Error:", err);
        }
    });

    // Chat Message
    socket.on('chat_message', (msg) => {
        // Save to DB with user_id
        try {
            const msgId = msg.room + "_" + msg.time + "_" + msg.user;
            const stmt = db.prepare('INSERT INTO messages (id, user, avatar, content, type, time, room, user_id, reactions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
            stmt.run(msgId, msg.user, msg.avatar, typeof msg.content === 'object' ? JSON.stringify(msg.content) : msg.content, msg.type, msg.time, msg.room, msg.userId || null, '[]');
        } catch (err) {
            console.error("DB Save Error:", err);
        }

        if (msg.room === 'global') {
            io.emit('chat_message', msg);
        } else {
            const participants = msg.room.split('_');
            const recipientName = participants.find(p => p !== msg.user);

            if (recipientName) {
                // Find by name OR username (case-insensitive)
                const recipientSocketId = Object.keys(connectedUsers).find(id => {
                    const u = connectedUsers[id];
                    return (u.name && u.name.toLowerCase() === recipientName.toLowerCase()) ||
                        (u.username && u.username.toLowerCase() === recipientName.toLowerCase());
                });
                if (recipientSocketId) {
                    io.to(recipientSocketId).emit('chat_message', msg);
                }
            }
            socket.emit('chat_message', msg);
        }
    });

    // Message Reaction
    socket.on('message_reaction', (data) => {
        const { messageId, emoji, user, room } = data;

        let reactions = [];
        let isFromDB = false;

        // 1. Try to get current reactions from DB
        try {
            const msg = db.prepare('SELECT reactions FROM messages WHERE id = ?').get(messageId);
            if (msg) {
                reactions = JSON.parse(msg.reactions || '[]');
                isFromDB = true;
            }
        } catch (err) {
            console.warn("[REACTION] DB Lookup failed, falling back to memory:", err.message);
        }

        // 2. If not in DB, check Memory Fallback
        if (!isFromDB) {
            if (reactionMemory.has(messageId)) {
                reactions = reactionMemory.get(messageId);
            } else {
                console.log(`[REACTION] Message ${messageId} not in DB or Memory. initializing new reaction set.`);
                // Assume empty start if we know nothing
            }
        }

        // 3. Apply Reaction Logic (Toggle/Switch)
        const existingUserReactionIndex = reactions.findIndex(r => r.user === user);
        let newEmojiBroadcast = null;

        if (existingUserReactionIndex > -1) {
            const oldEmoji = reactions[existingUserReactionIndex].emoji;
            reactions.splice(existingUserReactionIndex, 1);
            if (oldEmoji !== emoji) {
                reactions.push({ emoji, user });
                newEmojiBroadcast = emoji;
            }
        } else {
            reactions.push({ emoji, user });
            newEmojiBroadcast = emoji;
        }

        // 4. Save Back
        if (isFromDB) {
            try {
                const updatedReactions = JSON.stringify(reactions);
                db.prepare('UPDATE messages SET reactions = ? WHERE id = ?').run(updatedReactions, messageId);
            } catch (err) { console.error("[REACTION] DB Update error:", err.message); }
        }

        // Always save to memory as well/fallback
        reactionMemory.set(messageId, reactions);

        // 5. Broadcast
        io.emit('message_reaction', { messageId, reactions, room, newEmoji: newEmojiBroadcast });
        console.log(`[REACTION] User ${user} updated reaction to ${emoji} for message ${messageId} (Stored in ${isFromDB ? 'DB' : 'Memory'})`);
    });

    // Message Pinning
    socket.on('pin_message', (data) => {
        const { messageId, room, pinnedBy } = data;
        try {
            // Upsert pin for the room
            db.prepare('INSERT OR REPLACE INTO pinned_messages (room, message_id, pinned_by) VALUES (?, ?, ?)').run(room, messageId, pinnedBy);

            // Get full message details to broadcast
            const pinned = db.prepare('SELECT m.*, p.pinned_by FROM messages m JOIN pinned_messages p ON m.id = p.message_id WHERE p.room = ?').get(room);
            io.emit('pin_update', pinned); // Broadcast to everyone (or filter by room if needed, but io.emit is fine for global simplicity here)
            console.log(`[PIN] Message ${messageId} pinned in room ${room} by ${pinnedBy}`);
        } catch (err) {
            console.error("Pin Error:", err);
        }
    });

    socket.on('unpin_message', (data) => {
        const { room } = data;
        try {
            db.prepare('DELETE FROM pinned_messages WHERE room = ?').run(room);
            io.emit('pin_update', null);
            console.log(`[UNPIN] Message unpinned in room ${room}`);
        } catch (err) {
            console.error("Unpin Error:", err);
        }
    });

    // Typing
    socket.on('typing', ({ room, user }) => {
        if (room === 'global') {
            socket.broadcast.emit('typing', { room, user });
        } else {
            const participants = room.split('_');
            const recipientName = participants.find(p => p !== user);
            const recipientSocketId = Object.keys(connectedUsers).find(id => {
                const u = connectedUsers[id];
                return (u.name && u.name.toLowerCase() === recipientName.toLowerCase()) ||
                    (u.username && u.username.toLowerCase() === recipientName.toLowerCase());
            });
            if (recipientSocketId) {
                io.to(recipientSocketId).emit('typing', { room, user });
            }
        }
    });

    // Call Signals (WebRTC)
    socket.on('call_signal', (data) => {
        const targetSocketId = Object.keys(connectedUsers).find(id => {
            const u = connectedUsers[id];
            return (u.name && u.name.toLowerCase() === data.target.toLowerCase()) ||
                (u.username && u.username.toLowerCase() === data.target.toLowerCase());
        });
        if (targetSocketId) {
            io.to(targetSocketId).emit('call_signal', {
                type: data.type,
                sender: connectedUsers[socket.id].name,
                payload: data.payload,
                room: data.room
            });
        }
    });

    // Delete Message
    socket.on('delete_message', (data) => {
        const { messageId, room, user } = data;
        try {
            db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
            reactionMemory.delete(messageId); // Clear from memory too

            if (room === 'global') {
                io.emit('message_deleted', { messageId });
            } else {
                const participants = room.split('_');
                const recipientName = participants.find(p => p !== user);
                const recipientSocketId = Object.keys(connectedUsers).find(id => {
                    const u = connectedUsers[id];
                    return (u.name && u.name.toLowerCase() === recipientName.toLowerCase()) ||
                        (u.username && u.username.toLowerCase() === recipientName.toLowerCase());
                });
                if (recipientSocketId) {
                    io.to(recipientSocketId).emit('message_deleted', { messageId });
                }
                socket.emit('message_deleted', { messageId });
            }
            console.log(`[DELETE] Message ${messageId} deleted from room ${room}`);
        } catch (err) {
            console.error("Delete Error:", err);
        }
    });

    // Live Reaction (YouTube-style floating emoji)
    socket.on('live_reaction', (data) => {
        const { emoji, user, room } = data;
        console.log(`[LIVE REACTION] ${user} sent ${emoji} in room ${room}`);

        if (room === 'global') {
            // Broadcast to everyone
            io.emit('live_reaction', { emoji, user });
        } else {
            // Private room: send to both participants
            socket.emit('live_reaction', { emoji, user });
            const participants = room.split('_');
            const recipientName = participants.find(p => p !== user);
            if (recipientName) {
                const recipientSocketId = Object.keys(connectedUsers).find(id => {
                    const u = connectedUsers[id];
                    return (u.name && u.name.toLowerCase() === recipientName.toLowerCase()) ||
                        (u.username && u.username.toLowerCase() === recipientName.toLowerCase());
                });
                if (recipientSocketId) {
                    io.to(recipientSocketId).emit('live_reaction', { emoji, user });
                }
            }
        }
    });

    socket.on('disconnect', () => {
        delete connectedUsers[socket.id];
        io.emit('update_users', Object.values(connectedUsers));
        console.log('User disconnected:', socket.id);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
