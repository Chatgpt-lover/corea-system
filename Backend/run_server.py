"""
Convenience script to start the Classroom Engagement Monitor backend server.
"""

import sys
import os

# Ensure the root project directory is in the import search path
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

import uvicorn

if __name__ == "__main__":
    print("=" * 60)
    print("Classroom Engagement Monitor - FastAPI Backend")
    print("API documentation: http://localhost:8000/docs")
    print("WebSocket endpoint: ws://localhost:8000/ws/live")
    print("=" * 60)
    uvicorn.run("Backend.main:app", host="0.0.0.0", port=8000, reload=True)
