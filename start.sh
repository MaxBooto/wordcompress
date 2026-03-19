echo "Démarrage du backend et frontend..."

cd backend
npm start &
BACKEND_PID=$!

cd ../frontend
npm run dev

kill $BACKEND_PID