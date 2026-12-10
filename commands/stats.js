import { SlashCommandBuilder, EmbedBuilder } from "discord.js";

const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID;
const statsCache = {
    data: null,
    expiresAt: 0
};

const apiKeys = [
    process.env.YOUTUBE_API_KEY_7,
    process.env.YOUTUBE_API_KEY_8,
    process.env.YOUTUBE_API_KEY_9
];
let apiKeyIndex = 0;

function getKey() {
    const key = apiKeys[apiKeyIndex];
    apiKeyIndex = (apiKeyIndex + 1) % apiKeys.length;
    return key;
}

async function fetchChannelStats() {
    let tries = 0;
    while (tries < apiKeys.length) {
        const key = getKey();
        const url = `https://www.googleapis.com/youtube/v3/channels?part=statistics,snippet&id=${CHANNEL_ID}&key=${key}`;
        try {
            const response = await fetch(url, {signal: AbortSignal.timeout(10000)});
            if (!response.ok) {
                throw new Error(`HTTP error: ${response.status}`);
            }

            const data = await response.json();
            if (data.error) {
                tries++;
            } else {
                return data;
            }
        } catch (err) {
            tries++;
        }
    }
    console.log('All API keys failed for fetching channel stats');
    return null;
}

async function getChannelStats() {
    if (statsCache.data && Date.now() < statsCache.expiresAt) {
        return statsCache.data;
    }

    const data = await fetchChannelStats();
    const channel = data?.items?.[0];
    if (!channel?.statistics || !channel.snippet) {
        return null;
    }

    statsCache.data = channel;
    statsCache.expiresAt = Date.now() + 15 * 60_000;
    return channel;
}

export default {
    data: new SlashCommandBuilder()
        .setName('stats')
        .setDescription('View the current statistics on the channel'),
    async execute (interaction) {
        await interaction.deferReply();

        const stats = await getChannelStats();
        if (!stats) {
            return interaction.editReply({content: 'Failed to fetch channel stats', flags: 64});
        }

        const { subscriberCount, videoCount, viewCount } = stats.statistics;
        const { title, thumbnails, publishedAt } = stats.snippet;

        const embed = new EmbedBuilder()
            .setTitle(`${title} - Channel Statistics`)
            .setColor('#FF0000')
            .setThumbnail(thumbnails.default.url)
            .addFields(
                {name: 'Subscribers', value: subscriberCount.toString(), inline: true},
                {name: 'Videos', value: videoCount.toString(), inline: true},
                {name: 'Total views', value: viewCount.toString(), inline: true},
                {name: 'Channel Created', value: new Date(publishedAt).toLocaleDateString(), inline: true}
            );

        await interaction.editReply({embeds: [embed]});
    }
}
