import { assertRuntimeEnv } from './config/env.js';
import connectDB from './db/index.js';
import app from './app.js';

const startServer = async () => {
    try {
        assertRuntimeEnv('api');
        await connectDB();
        const port = Number(process.env.PORT || 8000);
        const server = app.listen(port, () => {
            console.log(`Server is running on port ${port}`);
        });

        server.on('error', (error: Error) => {
            console.error('Server error:', error.message);
            process.exit(1);
        });
    } catch (error) {
        console.error('Startup failed:', error instanceof Error ? error.message : error);
        process.exit(1);
    }
};

startServer();
