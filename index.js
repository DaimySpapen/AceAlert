import { Client, GatewayIntentBits, Collection, ActivityType, PermissionFlagsBits, RESTEvents } from "discord.js";
import { startHttpServer } from "./healthCheck.js";
import database from "./database.js";
import { fileURLToPath } from "url";
import fs from "fs/promises";
import path from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const playlistId = process.env.YOUTUBE_UPLOADS_PLAYLIST_ID?.trim();
if (!playlistId) throw new Error('YOUTUBE_UPLOADS_PLAYLIST_ID is required to poll uploads');

const client = new Client({intents: [GatewayIntentBits.Guilds]});
client.commands = new Collection();

const maxVideoAgeMs = 15 * 60_000;
let isCheckingVideo = false;

const apiKeys = [
    process.env.YOUTUBE_API_KEY_1,
    process.env.YOUTUBE_API_KEY_2,
    process.env.YOUTUBE_API_KEY_3,
    process.env.YOUTUBE_API_KEY_4,
    process.env.YOUTUBE_API_KEY_5,
    process.env.YOUTUBE_API_KEY_6
].filter(Boolean);
let apiKeyIndex = 0;

// load all slash commands
const commandsPath = path.join(__dirname, 'commands');
const commandFiles = (await fs.readdir(commandsPath)).filter(file => file.endsWith('.js'));
for (const file of commandFiles) {
    const filePath = path.join(commandsPath, file);
    const command = (await import(`file://${filePath.replace(/\\/g, '/')}`)).default;
    client.commands.set(command.data.name, command);
}

// function to get next api key
function getAPIKey() {
    const key = apiKeys[apiKeyIndex];
    apiKeyIndex = (apiKeyIndex + 1) % apiKeys.length;
    return key;
}

// function to fetch the youtube url with retries
async function fetchWithRetries(url) {
    let retries = 0;
    while (retries < apiKeys.length) {
        const apiKey = getAPIKey();
        const fullURL = `${url}&key=${apiKey}`;
        try {
            const response = await fetch(fullURL, {signal: AbortSignal.timeout(10000)});
            if (!response.ok) {
                throw new Error(`HTTP error: ${response.status}`);
            }

            const data = await response.json();
            if (data.error) {
                console.error(`API Key Error (${apiKeyIndex}):`, data.error.message);
                retries++;
            } else {
                return data;
            }
        } catch (err) {
            console.error(`Fetch error with API key (${apiKeyIndex}):`, err.message);
            retries++;
        }
    }
    console.error('All API keys failed');
    return null;
}

async function wasAnnounced(channel, content, publishedAt) {
    if (channel.guild && !channel.permissionsFor(client.user)?.has(PermissionFlagsBits.ReadMessageHistory)) {
        throw new Error('Read Message History is required to verify a pending notification');
    }

    let before;
    while (true) {
        const messages = await channel.messages.fetch({limit: 100, before, cache: false});
        if (messages.some(message => message.author.id === client.user.id && message.content === content)) {
            return true;
        }
        if (messages.size < 100 || messages.last().createdTimestamp < publishedAt) return false;
        before = messages.last().id;
    }
}

async function notifyVideo(video, channelName) {
    const previous = database.getVideo(video.id);
    if (previous && (previous.status !== 'pending' || !previous.retry_due)) return;

    const channel = await client.channels.fetch(process.env.DISCORD_CHANNEL_ID);
    if (!channel?.isSendable()) {
        throw new Error('Discord notification channel unavailable');
    }

    const content = `Hey @everyone, ${channelName} just posted a new video! 🎥 Check it out:\n` +
        `https://www.youtube.com/watch?v=${video.id}`;
    const published = Date.parse(video.publishedAt);
    if (previous && await wasAnnounced(channel, content, published)) {
        database.markVideoSent(video.id);
        return;
    }

    const now = new Date();
    if (now.getTime() - published > maxVideoAgeMs) {
        database.addVideo(video.id, video.publishedAt, 'skipped');
        return;
    }
    const attempt = now.toISOString();
    const claimed = previous
        ? database.reclaimPending(video.id, previous.processed_at, attempt)
        : database.addVideo(video.id, video.publishedAt, 'pending', attempt);
    if (!claimed) return;

    // A rejection on a retry cannot rule out delivery on an earlier attempt.
    let retried = false;
    function trackRetry(request) {
        if (request.data.body?.nonce === video.id && request.retries > 0) retried = true;
    }
    client.rest.on(RESTEvents.Response, trackRetry);
    try {
        await channel.send({content, nonce: video.id, enforceNonce: true});
    } catch (err) {
        if (!retried && err.status >= 400 && err.status < 500 && err.status !== 408) {
            database.releasePending(video.id, attempt);
        }
        throw err;
    } finally {
        client.rest.off(RESTEvents.Response, trackRetry);
    }
    database.markVideoSent(video.id);
    console.log(`Notified video: ${video.id}`);
}

// function to check for new videos
async function checkNewVideo() {
    if (isCheckingVideo) return;
    isCheckingVideo = true;

    try {
        const url =
            'https://www.googleapis.com/youtube/v3/playlistItems' +
            `?playlistId=${playlistId}` +
            '&part=snippet,contentDetails' +
            '&maxResults=20';

        const data = await fetchWithRetries(url);
        if (!data || !Array.isArray(data.items)) {
            return;
        }

        const videos = data.items.filter(item =>
            item.snippet?.resourceId?.kind === 'youtube#video' &&
            item.contentDetails?.videoId &&
            item.contentDetails?.videoPublishedAt
        ).map(item => ({
            id: item.contentDetails.videoId,
            publishedAt: item.contentDetails.videoPublishedAt
        }));

        // first-run initialization
        if (!database.isInitialized()) {
            database.initialize(videos);
            console.log(`Database initialized with ${videos.length} videos. Historical notifications skipped.`);
            return;
        }

        const now = Date.now();
        for (const video of videos.reverse()) { // send the oldest ones first
            const published = Date.parse(video.publishedAt);
            if (!Number.isFinite(published) || published > now) continue;
            if (now - published > maxVideoAgeMs) {
                database.addVideo(video.id, video.publishedAt, 'skipped');
                continue;
            }
            try {
                await notifyVideo(video, 'AceOfCreation');
            } catch (err) {
                console.error(`Failed to notify video ${video.id}: ${err}`);
            }
        }
    } catch (err) {
        console.error('Error checking for new videos:', err.message);
    } finally {
        isCheckingVideo = false;
    }
}

function healthCheck() {
    const status = client.isReady();
    return status;
}

// client ready event
client.once('clientReady', async () => {
    console.log(`${client.user.tag} is online`);
    client.user.setActivity({name: 'AceOfCreation', type: ActivityType.Listening});
    await checkNewVideo();
    setInterval(checkNewVideo, 3 * 60_000);
    startHttpServer();
});

// event handler for slash commands
client.on('interactionCreate', async interaction => {
    if (interaction.isCommand()) {
        const command = client.commands.get(interaction.commandName);
        if (command) {
            try {
                await command.execute(interaction);
            } catch (err) {
                console.error('Error executing command:', err);
                try {
                    if (!interaction.deferred && !interaction.replied) {
                        await interaction.reply({content: '❌ Something went wrong with the command!', flags: 64});
                    } else {
                        await interaction.editReply({content: '❌ Something went wrong with the command!'});
                    }
                } catch (err) {
                    console.warn('Failed to reply to failed interaction:\n', err.message);
                }
            }
        }
    }
});

// log in the discord client
client.login(process.env.DISCORD_TOKEN);

process.on('SIGINT', async () => {
    console.log('Shutting down AceAlert...');
    client.destroy()
    .then(() => {
        console.log('Client destroyed. Exiting...');
        return new Promise(res => setTimeout(res, 1000));
    })
    .then(() => process.exit(0))
    .catch(err => {
        console.error('Error during shutdown:', err);
        process.exit(1);
    });
});

export default {healthCheck};
